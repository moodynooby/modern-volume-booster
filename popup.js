const {
  browserApi,
  MIN_DB,
  MAX_DB,
  normalizeDb,
  normalizeSiteSettingsEntryInput,
  formatDb,
  callApi,
  storageGet,
  storageSet,
  tabsQuery,
  tabsGet,
  tabsSendMessage,
  TOP_FRAME_OPTIONS,
  runtimeSendMessage,
  tabsReload,
  openOptionsPage,
  domainMatchesSaved,
  isUrlRememberedByEntry,
  isUrlBlockedByEntry,
  isUrlBlockedByEntries,
  entriesBlockingUrl,
  getSiteSettingsKey,
  isRestrictedUrl,
  handleError,
  BOOST_LIMIT_NOTE
} = globalThis.VolumeControlShared;
const sharedExtractRootDomain = globalThis.VolumeControlShared.extractRootDomain;
const WHEEL_STEP_DB = 1;  // volume change per wheel notch (matches hotkey step)
let siteSettingsSaveChain = Promise.resolve();
let volumeRequestGeneration = 0;
let volumeEditGeneration = 0;
let volumeDeliveryChain = Promise.resolve();
let normalizerRequestGeneration = 0;
let normalizerDeliveryChain = Promise.resolve();
let muteRequestGeneration = 0;
let muteDeliveryChain = Promise.resolve();
let monoRequestGeneration = 0;
let monoDeliveryChain = Promise.resolve();
let rememberRequestGeneration = 0;
let rememberDeliveryChain = Promise.resolve();

function mutateSiteSettings(mutation) {
  return runtimeSendMessage({ command: "mutateSiteSettings", mutation });
}

function mutateSiteNormalizerSettings(mutation) {
  return runtimeSendMessage({ command: "mutateSiteNormalizerSettings", mutation });
}

function mutateAccessLists(mutation) {
  return runtimeSendMessage({ command: "mutateAccessLists", mutation });
}

function formatVolumePercent(dB) {
  const n = Number(dB);
  if (!Number.isFinite(n)) return "100%";
  return `${Math.round(Math.pow(10, n / 20) * 100)}%`;
}

function parseVolumeText(value) {
  const raw = String(value == null ? "" : value).trim();
  if (!raw) return null;
  if (raw.endsWith("%")) {
    const pct = Number(raw.slice(0, -1).trim());
    if (!Number.isFinite(pct) || pct <= 0) return null;
    return normalizeDb(Math.round(20 * Math.log10(pct / 100)));
  }
  if (/^[+-]?\d+$/.test(raw)) {
    return normalizeDb(Number(raw));
  }
  return null;
}

function isButtonActive(el) {
  return Boolean(el && (el.classList.contains("active") || el.classList.contains("muted")));
}

function setButtonActive(el, active) {
  if (!el) return;
  const on = Boolean(active);
  el.classList.toggle("active", on);
  el.setAttribute("aria-pressed", String(on));
}

function setButtonDisabled(el, disabled) {
  if (!el) return;
  const off = Boolean(disabled);
  el.disabled = off;
  el.classList.toggle("disabled", off);
  el.setAttribute("aria-disabled", String(off));
}

function updateDialRotation(dial, dB) {
  if (!dial) return;
  const numDb = Number(dB) || 0;
  const normalizedVolume = (numDb + 32) / 64;
  const angle = Math.max(-135, Math.min(135, normalizedVolume * 270 - 135));
  const indicator = dial.querySelector(".dial-indicator");
  if (indicator) {
    indicator.style.transform = `translateX(-50%) rotate(${angle}deg)`;
  }
}

const cached = {
  dial: null,
  slider: null,
  volumeText: null,
  limitNote: null,
  monoCheckbox: null,
  rememberCheckbox: null,
  rememberUrl: null,
  normalizerCheckbox: null,
  normalizerGain: null,
  peakMeter: null,
  peakMeterFill: null,
  peakMeterText: null,
  normalizerNote: null,
  enableCheckbox: null,
  muteBtn: null,
  activeTab: null,
  maxDb: MAX_DB,
  requestedDb: null,
  volumeEditPending: false,
  boostLimited: false,
  monoAvailable: true,
  normalizerAvailable: true,
  normalizerUnavailableReason: "",
  normalizerPending: false,
  mutePending: false,
  monoPending: false,
  shortcuts: {}
};

function normalizeControlDb(value) {
  return Math.min(normalizeDb(value), cached.maxDb);
}

function extractRootDomain(url) {
    return sharedExtractRootDomain(url, { nullForInvalid: true });
}

// Build the exclusion overlay's detail line from the SAME storage the
// content script enforces. Returns null when the URL is not excluded, so
// callers can use it as the verdict itself.
function exclusionOverlayDetail(data, tabUrl) {
    if (data.whitelistMode) {
        return "Whitelist mode is active, so only sites in Allowed Sites are controlled. Turn the power button on to allow this page, add it in Settings, or turn whitelist mode off.";
    }
    const blocking = entriesBlockingUrl(tabUrl, data.fqdns || []);
    if (!blocking.length) return null;
    const first = blocking[0];
    const extra = blocking.length > 1
        ? ` (and ${blocking.length - 1} more entr${blocking.length === 2 ? "y" : "ies"})`
        : "";
    return `This page matched your blocklist entry "${first}"${extra}. Turn the power button on to remove the blocking entries and reload the page, or edit the list in Settings.`;
}

document.addEventListener('DOMContentLoaded', () => {
  const dial = document.getElementById('volume-dial');
  const isAndroid = /Android/i.test(navigator.userAgent);

  const settingsBtn = document.getElementById('settings');
  if (settingsBtn) {
      settingsBtn.addEventListener('click', () => {
          if (browserApi.runtime.openOptionsPage) {
              openOptionsPage().catch(console.error);
          } else {
              window.open(browserApi.runtime.getURL('options.html'));
          }
      });
  }

  // Mouse wheel: change volume by WHEEL_STEP_DB per notch while the popup is open.
  let wheelRemainder = 0;
  document.addEventListener('wheel', (e) => {
    const tab = cached.activeTab;
    if (!tab) return;
    if (document.activeElement && document.activeElement.id === 'volume-text') return;

    const delta = Number(e.deltaY) *
        (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 120 : 1);
    if (!Number.isFinite(delta) || delta === 0) return;
    let adjustment = delta;
    if (Math.abs(delta) >= 15) {
      wheelRemainder = 0;
    } else {
      if (wheelRemainder && Math.sign(delta) !== Math.sign(wheelRemainder)) {
        wheelRemainder = 0;
      }
      wheelRemainder += delta;
      if (Math.abs(wheelRemainder) < 15) return;
      adjustment = wheelRemainder;
      wheelRemainder -= Math.sign(wheelRemainder) * 15;
    }

    const dialEl = cached.dial || dial;
    const currentDb = dialEl ? (Number(dialEl.dataset.value) || 0) : 0;
    const direction = adjustment > 0 ? -1 : 1;
    const nextDb = normalizeControlDb(currentDb + direction * WHEEL_STEP_DB);
    if (nextDb === currentDb) return;

    e.preventDefault();
    setVolume(nextDb, tab);
  }, { passive: false });

  refreshShortcutHints().catch(() => {});
  listenForEvents();
});

async function listenForEvents() {
  try {
    let tabs = await tabsQuery({ active: true, currentWindow: true });
    // On some Android builds the action UI has its own browsing context.
    // Fall back to the most recently focused browser window, not an extension tab.
    if (!tabs?.[0]?.url || /^(moz-extension|about):/.test(tabs[0].url)) {
      const fallback = await tabsQuery({ active: true, lastFocusedWindow: true });
      if (fallback?.[0]?.url && !/^(moz-extension|about):/.test(fallback[0].url)) tabs = fallback;
    }
    handleTabs(tabs);
  } catch (error) {
    handleError(error);
  }
}

// Storage-backed exclusion verdict, used whenever the content script cannot
// authoritatively answer { status: "active" } (blocked listener, missing
// content script, or an unanswered message).
async function checkExclusionFromStorage(tab) {
    try {
        // Resolve the live URL: an SPA may have navigated after the tab
        // snapshot was captured, and this fallback verdict must agree with
        // updateEnableSwitch's live-URL decision.
        const tabUrl = (await currentTabUrl(tab)) || tab.url;
        const domain = extractRootDomain(tabUrl);
        if (!domain) {
            showError({ type: "exclusion" });
            return;
        }
        const data = await storageGet({ fqdns: [], whitelist: [], whitelistMode: false, whitelistSeparatedV1: false, siteSettings: {} });
        let isExcluded = false;
        let detail = null;
        if (data.whitelistMode) {
            const explicitAllowed = (data.whitelist || []).some(entry => isUrlRememberedByEntry(tabUrl, entry));
            const legacyAllowed = !data.whitelistSeparatedV1 && Boolean(getSiteSettingsKey(data.siteSettings || {}, tabUrl));
            isExcluded = !(explicitAllowed || legacyAllowed);
            if (isExcluded) detail = exclusionOverlayDetail(data, tabUrl);
        } else {
            detail = exclusionOverlayDetail(data, tabUrl);
            isExcluded = detail !== null;
        }
        if (isExcluded) showError({ type: "exclusion", detail });
    } catch (e) {
        showError({ type: "exclusion" });
    }
}

function handleTabs(tabs) {
    const currentTab = tabs && tabs[0];
    
    if (!currentTab || !currentTab.url) {
        showError({ message: "No active tab." });
        return;
    }

    if (isRestrictedUrl(currentTab.url)) {
        showError({ message: "Volume control is not available on system pages." });
        const powerBtn = document.getElementById('power-toggle');
        if (powerBtn) powerBtn.style.display = 'none';
        return;
    }

    updateEnableSwitch(currentTab);

    tabsSendMessage(currentTab.id, { command: "checkExclusion" }, TOP_FRAME_OPTIONS)
        .catch(() => null)
        .then((response) => {
            if (response && response.status === "active") return;
            return checkExclusionFromStorage(currentTab);
        })
        .catch(() => {
            showError({ type: "exclusion" });
        });
    
    initializeControls(currentTab);
}

async function updateEnableSwitch(tab) {
    const powerBtn = document.getElementById('power-toggle');
    const tabUrl = (await currentTabUrl(tab)) || tab.url;
    const domain = extractRootDomain(tabUrl);
    
    if (!domain) {
        if (powerBtn) powerBtn.style.display = 'none';
        return;
    } else {
        if (powerBtn) powerBtn.style.display = '';
    }

    try {
        const data = await storageGet({ fqdns: [], whitelist: [], whitelistMode: false, whitelistSeparatedV1: false, siteSettings: {} });

        if (data.whitelistMode) {
            const explicitAllowed = (data.whitelist || []).some(entry => isUrlRememberedByEntry(tabUrl, entry));
            const legacyAllowed = !data.whitelistSeparatedV1 && Boolean(getSiteSettingsKey(data.siteSettings || {}, tabUrl));
            const isAllowed = explicitAllowed || legacyAllowed;
            if (powerBtn) {
                setButtonActive(powerBtn, isAllowed);
                powerBtn.title = isAllowed
                    ? "This site is explicitly allowed in whitelist mode. Click to disable."
                    : "This site is not in your whitelist. Click to allow and reload the page.";
                powerBtn.onclick = () => {
                    toggleSitePermission(domain, isAllowed, tab.id, tabUrl);
                };
            }
            if (!isAllowed) showError({ type: "exclusion", detail: exclusionOverlayDetail(data, tabUrl) });
            return;
        }

        const isExcluded = isUrlBlockedByEntries(tabUrl, data.fqdns || []);

        if (powerBtn) {
            setButtonActive(powerBtn, !isExcluded);
            powerBtn.title = isExcluded
                ? "This site is in your blocklist. Click to remove the blocking entries and reload the page."
                : "Disable BoomRotary on this site";
            powerBtn.onclick = () => {
                toggleSitePermission(domain, !isExcluded, tab.id, tabUrl);
            };
        }

        if (isExcluded) {
            showError({ type: "exclusion", detail: exclusionOverlayDetail(data, tabUrl) });
        }
    } catch (e) {
        handleError(e);
    }
} 

async function toggleSitePermission(domain, shouldExclude, tabId, tabUrl) {
    try {
        // Resolve the live URL/domain at click time as well: the navigation
        // can also happen after updateEnableSwitch painted the switch.
        const liveUrl = await currentTabUrl({ id: tabId });
        const url = liveUrl || tabUrl || domain;
        const entry = extractRootDomain(url) || domain || url;
        const result = await mutateAccessLists({
            type: "setSiteActive",
            url,
            entry,
            active: !shouldExclude
        });
        if (!result || !result.ok) throw new Error(result && result.reason ? result.reason : "Could not update site access");

        await tabsReload(tabId);
        window.close();
    } catch (e) {
        handleError(e);
    }
} 

function setDisplayedVolume(dB) {
  const normalizedDb = normalizeControlDb(dB);
  const dial = cached.dial || document.querySelector("#volume-dial");
  const text = cached.volumeText || document.querySelector("#volume-text");

  if (dial) {
    dial.dataset.value = String(normalizedDb);
    updateDialRotation(dial, normalizedDb);
  }
  if (text) text.value = formatVolumePercent(normalizedDb);
  // This caution must not depend on Normalize, since manually boosted
  // playback still uses a compressor rather than true-peak brick-wall DSP.
  const boostWarning = document.querySelector("#volume-boost-warning");
  if (boostWarning) boostWarning.classList.toggle("hidden", normalizedDb < 6);

  return normalizedDb;
}

function shortcutToAria(shortcut) {
  return String(shortcut || '')
    .replace(/\bUp\b/g, 'ArrowUp')
    .replace(/\bDown\b/g, 'ArrowDown')
    .replace(/\bLeft\b/g, 'ArrowLeft')
    .replace(/\bRight\b/g, 'ArrowRight');
}

function applyShortcutHintsToControls() {
  const shortcuts = cached.shortcuts || {};
  const dial = cached.dial || document.querySelector("#volume-dial");
  const monoBtn = cached.monoCheckbox || document.querySelector("#mono-toggle");
  const muteBtn = cached.muteBtn || document.querySelector("#mute-toggle");
  const muted = muteBtn && muteBtn.getAttribute("aria-pressed") === "true";

  const volumeCombos = [
    shortcuts["volume-up"],
    shortcuts["volume-down"],
    shortcuts["volume-reset"]
  ].filter(Boolean);

  if (dial) {
    dial.title = muted
      ? "Volume (muted) - click Unmute to hear audio"
      : (volumeCombos.length ? `Volume shortcuts: ${volumeCombos.join(" / ")}` : "Volume control");
    const aria = volumeCombos.map(shortcutToAria).filter(Boolean).join(" ");
    if (aria) dial.setAttribute("aria-keyshortcuts", aria);
    else dial.removeAttribute("aria-keyshortcuts");
  }

  const monoShortcut = shortcuts["toggle-mono"] || "";
  if (monoBtn) {
    if (monoShortcut) monoBtn.setAttribute("aria-keyshortcuts", shortcutToAria(monoShortcut));
    else monoBtn.removeAttribute("aria-keyshortcuts");
    if (!monoBtn.disabled) {
      monoBtn.title = monoShortcut ? `Toggle Mono Audio (${monoShortcut})` : "Toggle Mono Audio";
    }
  }

  if (muteBtn) {
    const muteShortcut = shortcuts["toggle-mute"] || "";
    const action = muted ? "Unmute" : "Mute";
    muteBtn.title = muteShortcut ? `${action} (${muteShortcut})` : action;
    if (muteShortcut) muteBtn.setAttribute("aria-keyshortcuts", shortcutToAria(muteShortcut));
    else muteBtn.removeAttribute("aria-keyshortcuts");
  }
}

async function refreshShortcutHints() {
  if (!browserApi || !browserApi.commands || typeof browserApi.commands.getAll !== "function") return;
  try {
    const commands = await callApi(browserApi.commands.getAll.bind(browserApi.commands), []);
    cached.shortcuts = Object.fromEntries(
      (commands || []).filter(cmd => cmd && cmd.name).map(cmd => [cmd.name, cmd.shortcut || ""])
    );
    applyShortcutHintsToControls();
  } catch (e) {
    console.debug("Popup: commands.getAll failed", e);
  }
}

function applyMuteButtonState(muted) {
  const btn = cached.muteBtn || document.querySelector("#mute-toggle");
  if (!btn) return;
  const isMuted = Boolean(muted);
  btn.classList.toggle("muted", isMuted);
  btn.classList.toggle("active", isMuted);
  btn.setAttribute("aria-pressed", String(isMuted));
  const label = btn.querySelector("span");
  if (label) label.textContent = isMuted ? "Unmute" : "Mute";
  const popupContent = document.querySelector("#popup-content");
  if (popupContent) popupContent.classList.toggle("is-muted", isMuted);
  applyShortcutHintsToControls();
}

function applyMonoAvailability(state = {}) {
  const monoBtn = cached.monoCheckbox || document.querySelector("#mono-toggle");
  if (!monoBtn) return;

  const available = state.monoAvailable !== false;
  const reason = state.monoUnavailableReason || state.limitationReason || "";
  cached.monoAvailable = available;
  setButtonDisabled(monoBtn, !available);

  if (available) {
    applyShortcutHintsToControls();
  } else {
    const message = reason === "restricted"
      ? "Mono unavailable while DRM/restricted media is using fallback audio."
      : reason === "cross-origin"
        ? "Mono unavailable while cross-origin media is using fallback audio."
        : reason === "route-failed"
          ? "Mono unavailable because the WebAudio route could not be created."
          : reason === "native-route"
            ? "Mono unavailable while HTML Media Route Override is Force native volume fallback."
            : "Mono unavailable while WebAudio processing is unavailable.";
    monoBtn.title = message;
  }
}


function formatMeterDb(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= -90) return "−∞ dBFS";
  return `${n.toFixed(1)} dBFS`;
}

function applyNormalizerState(state = {}) {
  const checkbox = cached.normalizerCheckbox || document.querySelector("#normalizer-checkbox");
  const gainEl = cached.normalizerGain || document.querySelector("#normalizer-gain");
  const meter = cached.peakMeter || document.querySelector(".peak-meter");
  const fill = cached.peakMeterFill || document.querySelector("#peak-meter-fill");
  const text = cached.peakMeterText || document.querySelector("#peak-meter-text");
  const note = cached.normalizerNote || document.querySelector("#normalizer-note");
  const panel = checkbox ? checkbox.closest(".normalizer-panel") : null;

  // A site/path's enabled preference is distinct from the current media's
  // availability. Keep it stored/checked, but prevent changes while DRM,
  // unrouteable CORS, or forced native output makes analysis impossible.
  if (state.normalizerEnabled !== undefined && checkbox && !cached.normalizerPending) {
    checkbox.checked = Boolean(state.normalizerEnabled);
  }
  if (state.normalizerAvailable !== undefined) {
    cached.normalizerAvailable = state.normalizerAvailable !== false;
  }
  if (state.normalizerUnavailableReason !== undefined) {
    cached.normalizerUnavailableReason = state.normalizerUnavailableReason || "";
  } else if (state.limitationReason !== undefined) {
    cached.normalizerUnavailableReason = state.limitationReason || "";
  }
  const available = cached.normalizerAvailable;
  const enabled = Boolean(checkbox && checkbox.checked);
  const details = document.getElementById("normalizer-details");
  if (details) details.hidden = !enabled || !available;

  const reason = cached.normalizerUnavailableReason;
  const message = reason === "restricted"
    ? "Normalize cannot process DRM-protected audio in this browser."
    : reason === "cross-origin"
      ? "Normalize cannot analyze cross-origin audio without WebAudio access."
      : reason === "native-route"
        ? "Normalize requires WebAudio; Force native routing is selected."
        : "Normalize needs a supported WebAudio route and cannot process this media.";
  const explanation = enabled && !available
    ? message + " Your saved Normalize preference will resume when supported audio plays."
    : message;

  if (checkbox) {
    checkbox.disabled = !available;
    checkbox.setAttribute("aria-disabled", String(!available));
    checkbox.setAttribute("aria-describedby", available ? "" : "normalizer-note");
  }
  if (panel) {
    panel.classList.toggle("is-unavailable", !available);
    const label = panel.querySelector(".normalizer-switch");
    if (label) {
      label.title = available
        ? "Automatically even out loud and quiet audio"
        : explanation;
    }
  }
  // Keep the explanation OUTSIDE the collapsed meter section, even when
  // Normalize was off before the restriction appeared.
  if (note) {
    note.textContent = explanation;
    note.classList.toggle("hidden", available);
  }

  // Chrome runtime messages may JSON-serialize -Infinity as null.
  // Null means silence / unknown, not a full-scale 0 dBFS peak.
  const peakDb = typeof state.peakDb === "number" && Number.isFinite(state.peakDb)
    ? state.peakDb : -Infinity;
  const clampedPeak = Number.isFinite(peakDb) ? Math.max(-60, Math.min(0, peakDb)) : -60;
  const percent = ((clampedPeak + 60) / 60) * 100;
  if (fill) fill.style.width = `${percent.toFixed(2)}%`;
  if (text) text.textContent = formatMeterDb(peakDb);
  // Output sample peaks are not inter-sample true peaks. Warn if the meter
  // approaches full scale, without pretending the compressor is a hard cap.
  const peakWarning = document.getElementById("peak-safety-warning");
  if (peakWarning) {
    peakWarning.classList.toggle("hidden",
      !enabled || !available || !Number.isFinite(peakDb) || peakDb < -0.3);
  }
  if (meter) {
    meter.setAttribute("aria-valuenow", String(clampedPeak.toFixed(1)));
    meter.setAttribute("aria-valuetext", formatMeterDb(peakDb));
  }

  const gainDb = Number(state.normalizerGainDb);
  if (gainEl) {
    const shown = Number.isFinite(gainDb) ? gainDb : 0;
    gainEl.textContent = `Gain ${shown >= 0 ? "+" : ""}${shown.toFixed(1)} dB`;
  }
}

function applyAudioControlState(state = {}) {
  if (typeof state.requestedVolume === "number" && Number.isFinite(state.requestedVolume) &&
      !cached.volumeEditPending) {
    cached.requestedDb = normalizeDb(state.requestedVolume);
  }
  const maxDb = Number.isFinite(Number(state.maxDb)) ? normalizeDb(state.maxDb) : MAX_DB;

  cached.maxDb = Math.min(MAX_DB, Math.max(MIN_DB, maxDb));
  cached.boostLimited = Boolean(state.boostLimited) || cached.maxDb <= 0;

  const dial = cached.dial || document.querySelector("#volume-dial");
  const note = cached.limitNote || document.querySelector("#volume-limit-note");

  if (dial) {
    if (normalizeDb(dial.dataset.value) > cached.maxDb) setDisplayedVolume(cached.maxDb);
  }

  if (note) {
    const normalizerUnavailable = state.normalizerAvailable === false;
    const restriction = state.limitation || BOOST_LIMIT_NOTE;
    note.textContent = normalizerUnavailable
      ? restriction + " Normalize is also unavailable until compatible WebAudio playback resumes."
      : restriction;
    note.classList.toggle("hidden", !cached.boostLimited);
  }

  applyMonoAvailability(state);
  applyNormalizerState(state);

  // Keep the mute button in sync with the content script's actual state.
  // This matters when a setVolume response carries a muted flag that was
  // changed elsewhere (e.g. via the hotkey while the popup was open).
  if (state.muted !== undefined && !cached.mutePending) applyMuteButtonState(state.muted);
}

async function refreshAudioControlState(tab, shouldApply = () => true) {
    if (!tab || tab.id === undefined) return null;

    // Ask ONLY the top frame (frameId 0). The top frame owns the page's media
    // elements and therefore the boost-limit/DRM verdict. An unframed query is
    // answered by whichever frame responds first — on pages that embed iframes
    // (captcha, payment, ads), those frames' content scripts answer with their
    // own unrestricted state, making the DRM/boost-limit note flicker in and
    // out while the volume slider is dragged.
    const volumeGenerationAtRequest = volumeRequestGeneration;
    const volumeEditGenerationAtRequest = volumeEditGeneration;
    const response = await tabsSendMessage(tab.id, { command: "getAudioControlState" }, TOP_FRAME_OPTIONS).catch(handleError);
    const state = response && response.response ? response.response : null;

    if (state && shouldApply()) {
        applyAudioControlState(state);
        if (state.volume !== undefined &&
            volumeGenerationAtRequest === volumeRequestGeneration &&
            volumeEditGenerationAtRequest === volumeEditGeneration) setDisplayedVolume(state.volume);
        if (state.mono !== undefined && cached.monoCheckbox && !cached.monoPending) setButtonActive(cached.monoCheckbox, Boolean(state.mono));
        if (state.muted !== undefined && !cached.mutePending) applyMuteButtonState(state.muted);
    }

    return state;
}

async function pollAudioControlState(tab) {
    if (!tab || tab.id === undefined) return null;
    await syncRememberContext(tab).catch(handleError);
    const volumeGenerationAtRequest = volumeRequestGeneration;
    const volumeEditGenerationAtRequest = volumeEditGeneration;
    const response = await tabsSendMessage(tab.id, { command: "getAudioControlState" }, TOP_FRAME_OPTIONS).catch(() => null);
    const state = response && response.response ? response.response : null;
    if (!state) return null;
    // Refresh the verdict-driven UI (note, slider range, mono/mute state)
    // AND the volume slider + dB text: an out-of-band change (hotkey, another
    // UI) must not leave the displayed value stale, or the next drag/wheel
    // would commit the stale value and silently revert the change.
    // The slider is NOT repainted mid-drag: volumeEditGeneration changes on
    // every input event, so a poll landing during a drag is skipped (no
    // stale-flash snap-back) and applies on the next poll after the drag ends.
    applyAudioControlState(state);
    if (state.volume !== undefined &&
        volumeGenerationAtRequest === volumeRequestGeneration &&
        volumeEditGenerationAtRequest === volumeEditGeneration) setDisplayedVolume(state.volume);
    if (state.mono !== undefined && cached.monoCheckbox && !cached.monoPending) setButtonActive(cached.monoCheckbox, Boolean(state.mono));
    if (state.muted !== undefined && !cached.mutePending) applyMuteButtonState(state.muted);
    return state;
}


async function pollMeterState(tab) {
    // Restricted DRM/CORS and forced-native routes cannot produce analyzer
    // samples. Skip the 125ms meter queries until routing becomes available.
    if (!tab || tab.id === undefined || !cached.normalizerCheckbox?.checked ||
        !cached.normalizerAvailable) return null;
    const response = await tabsSendMessage(tab.id, { command: "getMeterState" }, TOP_FRAME_OPTIONS).catch(() => null);
    const state = response && response.response ? response.response : null;
    if (state) applyNormalizerState(state);
    return state;
}

async function currentTabUrl(tab) {
    // A long-lived popup can outlast a same-tab SPA or playlist navigation.
    // Storage changes must apply to the URL currently open, not the snapshot
    // passed to initializeControls when the popup first appeared.
    if (!tab || !Number.isInteger(tab.id)) return null;
    try {
        const current = await tabsGet(tab.id);
        return current && typeof current.url === "string" ? current.url : null;
    } catch (e) {
        return null;
    }
}

async function syncRememberContext(tab) {
    const rememberBtn = cached.rememberCheckbox || document.getElementById("remember-toggle");
    if (!rememberBtn || !tab) return;
    const url = await currentTabUrl(tab);
    if (!url || url === cached.rememberUrl) return;
    const generation = rememberRequestGeneration;
    const data = await storageGet({ siteSettings: {} });
    if (generation !== rememberRequestGeneration || await currentTabUrl(tab) !== url) return;
    const key = getSiteSettingsKey(data.siteSettings || {}, url);
    cached.rememberUrl = url;
    setButtonActive(rememberBtn, Boolean(key));
}

async function saveSiteSettingsNow(tab) {
    try {
        const rememberBtn = cached.rememberCheckbox || document.getElementById("remember-toggle");
        if (!rememberBtn || !isButtonActive(rememberBtn) || !tab) return;
        const url = await currentTabUrl(tab);
        if (!url) return;
        if (cached.rememberUrl && url !== cached.rememberUrl) {
            await syncRememberContext(tab);
            return;
        }

        const defaultSettingsKey = normalizeSiteSettingsEntryInput(url);
        if (!defaultSettingsKey) return;

        const dial = cached.dial || document.getElementById("volume-dial");
        const monoBtn = cached.monoCheckbox || document.getElementById("mono-toggle");
        const muteBtn = cached.muteBtn || document.getElementById("mute-toggle");

        const patch = {
            volume: Number.isFinite(cached.requestedDb)
                ? normalizeDb(cached.requestedDb)
                : normalizeControlDb(dial?.dataset.value),
            mono: isButtonActive(monoBtn),
            muted: Boolean(muteBtn && muteBtn.classList.contains("muted"))
        };
        if (await currentTabUrl(tab) !== url) {
            await syncRememberContext(tab);
            return;
        }
        await mutateSiteSettings({
            type: "mergeForUrl",
            url,
            defaultKey: defaultSettingsKey,
            patch
        });
    } catch (e) {
        handleError(e);
    }
}

function saveSiteSettings(tab) {
    const run = () => saveSiteSettingsNow(tab);
    siteSettingsSaveChain = siteSettingsSaveChain.then(run, run);
    return siteSettingsSaveChain;
}

async function setVolume(dB, tab, options = {}) {
  const requestGeneration = ++volumeRequestGeneration;
  const requestedDb = setDisplayedVolume(dB);
  cached.requestedDb = normalizeDb(dB);
  cached.volumeEditPending = true;
  if (!tab) {
    cached.volumeEditPending = false;
    return;
  }

  // Serialize deliveries, not just UI responses. Otherwise a slow first
  // tabs.sendMessage can apply *after* a newer slider movement and leave
  // the real media volume older than the value visible in the popup.
  const deliver = async () => {
      // Drop obsolete requests that have not started delivery yet.
      if (requestGeneration !== volumeRequestGeneration) return;
      let normalizedDb = requestedDb;

      // Apply to all frames, but use only the top frame's state for verdicts.
      await tabsSendMessage(tab.id, {
          command: "setVolume",
          dB: normalizedDb
      }).catch(handleError);

      // A more recent request will be delivered after this one; do not
      // persist or display this now-obsolete response.
      if (requestGeneration !== volumeRequestGeneration) return;

      const response = await tabsSendMessage(tab.id, {
          command: "getAudioControlState"
      }, TOP_FRAME_OPTIONS).catch(handleError);
      if (requestGeneration !== volumeRequestGeneration) return;

      if (response && response.response) {
          // Preserve the requested gain from the authoritative content state.
          // Never replace it with response.volume while boost is capped.
          if (Number.isFinite(response.response.requestedVolume)) {
              cached.requestedDb = normalizeDb(response.response.requestedVolume);
          }
          applyAudioControlState(response.response);
          if (response.response.volume !== undefined) {
              normalizedDb = setDisplayedVolume(response.response.volume);
          }
      }

      if (options.showFeedback !== false) {
          const muted = (response && response.response && response.response.muted !== undefined)
              ? Boolean(response.response.muted)
              : Boolean(cached.muteBtn && cached.muteBtn.classList.contains("muted"));
          runtimeSendMessage({
              command: "showNativeVolumeFeedback",
              tabId: tab.id,
              dB: normalizedDb,
              muted
          }).catch(() => {});
      }
      cached.volumeEditPending = false;
      await saveSiteSettings(tab);
  };

  const next = volumeDeliveryChain.then(deliver, deliver);
  // Keep the chain usable even if a downstream API unexpectedly rejects.
  volumeDeliveryChain = next.catch(() => {});
  return next;
}

async function toggleMono(tab) {
  const monoBtn = cached.monoCheckbox || document.querySelector("#mono-toggle");
  if (!tab || !monoBtn || monoBtn.disabled || !cached.monoAvailable) return;
  const mono = !isButtonActive(monoBtn);
  setButtonActive(monoBtn, mono);
  const requestGeneration = ++monoRequestGeneration;
  cached.monoPending = true;

  const deliver = async () => {
      if (requestGeneration !== monoRequestGeneration) return;
      await tabsSendMessage(tab.id, { command: "setMono", mono }).catch(handleError);
      if (requestGeneration !== monoRequestGeneration) return;
      await saveSiteSettings(tab);
      if (requestGeneration === monoRequestGeneration) cached.monoPending = false;
  };
  const next = monoDeliveryChain.then(deliver, deliver);
  monoDeliveryChain = next.catch(() => {});
  return next;
}


async function toggleNormalizer(tab) {
  const checkbox = cached.normalizerCheckbox || document.querySelector("#normalizer-checkbox");
  // The preference is valid even if the player has not loaded yet.
  if (!tab || !checkbox || checkbox.disabled) return;

  const enabled = Boolean(checkbox.checked);
  const requestGeneration = ++normalizerRequestGeneration;
  cached.normalizerPending = true;
  applyNormalizerState({ normalizerEnabled: enabled });

  // Saving and delivering normalizer toggles concurrently can apply "on"
  // AFTER the user has already chosen "off". Serialize the mutation and
  // suppress stale operations that have not begun their storage write.
  const deliver = async () => {
      if (requestGeneration !== normalizerRequestGeneration) return;
      try {
          const url = await currentTabUrl(tab);
          if (requestGeneration !== normalizerRequestGeneration) return;
          const defaultKey = normalizeSiteSettingsEntryInput(url);
          if (!defaultKey) throw new Error("Cannot save a normalization preference for this URL");
          const result = await mutateSiteNormalizerSettings({
              type: "setForUrl",
              url,
              defaultKey,
              enabled
          });
          if (!result?.ok) throw new Error(result?.reason || "Could not save normalization setting");
          if (requestGeneration !== normalizerRequestGeneration) return;
          // Storage already broadcasts the preference to every frame; the
          // direct message merely accelerates the top frame.
          await tabsSendMessage(tab.id, { command: "setNormalizer", enabled }, TOP_FRAME_OPTIONS).catch(() => {});
      } catch (error) {
          if (requestGeneration === normalizerRequestGeneration) {
              cached.normalizerPending = false;
              applyNormalizerState({ normalizerEnabled: !enabled });
              handleError(error);
          }
          return;
      }
      if (requestGeneration === normalizerRequestGeneration) {
          cached.normalizerPending = false;
          await refreshAudioControlState(tab, () => requestGeneration === normalizerRequestGeneration);
      }
  };

  const next = normalizerDeliveryChain.then(deliver, deliver);
  normalizerDeliveryChain = next.catch(() => {});
  return next;
}

async function toggleMute(tab, muted) {
  if (!tab) return;
  const requestedMute = Boolean(muted);
  const requestGeneration = ++muteRequestGeneration;
  applyMuteButtonState(requestedMute);
  cached.mutePending = true;

  // Deliver in order: Chrome/Firefox messages can complete out of order,
  // and a stale mute reply must never repaint the newer user selection.
  const deliver = async () => {
      if (requestGeneration !== muteRequestGeneration) return;
      await tabsSendMessage(tab.id, { command: "setMute", muted: requestedMute }).catch(handleError);
      if (requestGeneration !== muteRequestGeneration) return;

      const response = await tabsSendMessage(
          tab.id, { command: "getAudioControlState" }, TOP_FRAME_OPTIONS
      ).catch(handleError);
      if (requestGeneration !== muteRequestGeneration) return;
      const state = response && response.response ? response.response : null;
      if (state) applyAudioControlState(state);
      const appliedMuted = state && state.muted !== undefined
          ? Boolean(state.muted) : requestedMute;
      // Restore the confirmed state only if this is still the latest toggle.
      cached.mutePending = false;
      applyMuteButtonState(appliedMuted);
      const dB = state && state.volume !== undefined
          ? Number(state.volume)
          : (Number(cached.dial && cached.dial.dataset.value) || 0);
      runtimeSendMessage({
          command: "showNativeVolumeFeedback",
          tabId: tab.id,
          dB,
          muted: appliedMuted
      }).catch(() => {});
      await saveSiteSettings(tab);
  };
  const next = muteDeliveryChain.then(deliver, deliver);
  muteDeliveryChain = next.catch(() => {});
  return next;
}

async function toggleRemember(tab) {
    if (!tab) return;
    const rememberBtn = cached.rememberCheckbox || document.getElementById("remember-toggle");
    if (!rememberBtn) return;
    const rememberEnabled = !isButtonActive(rememberBtn);
    setButtonActive(rememberBtn, rememberEnabled);
    const requestGeneration = ++rememberRequestGeneration;

    // An older in-flight save must not recreate a profile AFTER a later
    // Remember-off request removes it. The last clicked state wins.
    const deliver = async () => {
        if (requestGeneration !== rememberRequestGeneration) return;
        try {
            const url = await currentTabUrl(tab);
            if (requestGeneration !== rememberRequestGeneration) return;
            if (!url) return;
            const defaultSettingsKey = normalizeSiteSettingsEntryInput(url);
            if (!defaultSettingsKey) return;

            // A volume/mute/mono save may already be resolving tabs.get().
            // Let it finish before removing the remembered profile.
            await siteSettingsSaveChain;
            if (requestGeneration !== rememberRequestGeneration) return;
            // An explicit Remember click must apply to the live URL even if
            // the tab navigated since the popup opened. Keep the save guard in
            // sync with that URL instead of discarding the user's choice.
            cached.rememberUrl = url;
            if (rememberEnabled) {
                await saveSiteSettings(tab);
            } else {
                await mutateSiteSettings({ type: "removeForUrl", url });
            }
        } catch (e) {
            if (requestGeneration === rememberRequestGeneration) handleError(e);
        }
    };
    const next = rememberDeliveryChain.then(deliver, deliver);
    rememberDeliveryChain = next.catch(() => {});
    return next;
}

function showError(error) {
  const popupContent = document.querySelector("#popup-content");
  const errorContent = document.querySelector("#error-content");
  const exclusionMessage = document.querySelector(".exclusion-message");
  const settingsBtn = document.querySelector("#settings");
  
  if (popupContent) popupContent.classList.add("hidden");
  if (errorContent) errorContent.classList.add("hidden");
  if (exclusionMessage) exclusionMessage.classList.add("hidden");

  if (error.type === "exclusion") {
    if (popupContent) popupContent.classList.remove("hidden");
    if (exclusionMessage) {
        exclusionMessage.classList.remove("hidden");
        // v6.15: informative overlay (mirroring the DRM note's role/status
        // pattern) — say WHY the site is disabled: the matched blocklist
        // entry (site or path/wildcard), or whitelist mode. Falls back to a
        // generic line when the verdict came without storage data.
        const detail = exclusionMessage.querySelector(".exclusion-detail");
        if (detail) {
            detail.textContent = error.detail || "This site is excluded by your blocklist, or it is not in Allowed Sites while whitelist mode is active.";
        }
        // Make the exclusion message a live region so screen readers announce it,
        // and make it focusable so we can move focus to it.
        exclusionMessage.setAttribute("role", "alert");
        exclusionMessage.setAttribute("tabindex", "-1");
    }
    
    const top = document.querySelector(".top-controls");
    const left = document.querySelector(".left");
    if(top) top.classList.add("hidden");
    if(left) left.classList.add("hidden"); 
    document.body.classList.add("excluded-site");
    
    // Move focus to the settings button (still visible) so keyboard users have
    // an actionable element. Fall back to the exclusion message if the button
    // is hidden.
    if (settingsBtn && settingsBtn.offsetParent !== null) {
        settingsBtn.focus();
    } else if (exclusionMessage) {
        exclusionMessage.focus();
    }
  } else {
    if (errorContent) {
        errorContent.classList.remove("hidden");
        const errorParagraph = errorContent.querySelector("p");
        if (errorParagraph) {
            errorParagraph.textContent = error.message || "An error occurred";
            // Announce the error to assistive technology.
            errorParagraph.setAttribute("role", "alert");
            errorParagraph.setAttribute("tabindex", "-1");
            errorParagraph.focus();
        }
    }
  }
}

async function initializeControls(tab) {
    if (!tab) return;
    const initialVolumeGeneration = volumeRequestGeneration;
    const initialEditGeneration = volumeEditGeneration;
    const initialRememberGeneration = rememberRequestGeneration;
    const initialMonoGeneration = monoRequestGeneration;
    const initialMuteGeneration = muteRequestGeneration;
    cached.activeTab = tab;

    const dial = document.querySelector("#volume-dial");
    const volumeText = document.querySelector("#volume-text");
    const limitNote = document.querySelector("#volume-limit-note");
    const monoBtn = document.querySelector("#mono-toggle");
    const rememberBtn = document.querySelector("#remember-toggle");
    const normalizerCheckbox = document.querySelector("#normalizer-checkbox");
    const muteBtn = document.querySelector("#mute-toggle");

    cached.dial = dial;
    cached.slider = null;
    cached.volumeText = volumeText;
    cached.limitNote = limitNote;
    cached.monoCheckbox = monoBtn;
    cached.rememberCheckbox = rememberBtn;
    cached.rememberUrl = tab.url;
    cached.normalizerCheckbox = normalizerCheckbox;
    cached.normalizerGain = document.querySelector("#normalizer-gain");
    cached.peakMeter = document.querySelector(".peak-meter");
    cached.peakMeterFill = document.querySelector("#peak-meter-fill");
    cached.peakMeterText = document.querySelector("#peak-meter-text");
    cached.normalizerNote = document.querySelector("#normalizer-note");
    cached.muteBtn = muteBtn;

    if (muteBtn) {
        muteBtn.addEventListener("click", () => {
            const nextMuted = !muteBtn.classList.contains("muted");
            toggleMute(tab, nextMuted);
        });
    }

    applyAudioControlState({ maxDb: MAX_DB, boostLimited: false, limitation: "" });

    let volumeCommitTimer = null;
    let textCommitTimer = null;
    const cancelPendingVolumeCommit = () => {
        if (volumeCommitTimer !== null) clearTimeout(volumeCommitTimer);
        volumeCommitTimer = null;
    };
    const cancelPendingTextCommit = () => {
        if (textCommitTimer !== null) clearTimeout(textCommitTimer);
        textCommitTimer = null;
    };

    const commitDialVolume = (dB, immediate = false) => {
        volumeEditGeneration++;
        cancelPendingTextCommit();
        const normalizedDb = setDisplayedVolume(dB);
        if (immediate) {
            cancelPendingVolumeCommit();
            setVolume(normalizedDb, tab);
            return;
        }
        cancelPendingVolumeCommit();
        volumeCommitTimer = setTimeout(() => {
            volumeCommitTimer = null;
            setVolume(normalizedDb, tab);
        }, 40);
    };

    if (dial) {
        initializeDial(dial, commitDialVolume);
    }

    if (volumeText) {
      volumeText.addEventListener("input", () => {
            volumeEditGeneration++;
            cancelPendingVolumeCommit();
            cancelPendingTextCommit();
            const parsed = parseVolumeText(volumeText.value);
            if (parsed === null) return;
            textCommitTimer = setTimeout(() => {
                textCommitTimer = null;
                setVolume(parsed, tab);
            }, 300);
       });
      volumeText.addEventListener("change", () => {
           volumeEditGeneration++;
           cancelPendingVolumeCommit();
           if (textCommitTimer) { clearTimeout(textCommitTimer); textCommitTimer = null; }
           const parsed = parseVolumeText(volumeText.value);
            if (parsed !== null) {
                setVolume(parsed, tab);
            } else {
                const dialDb = dial ? Number(dial.dataset.value) : NaN;
                const fallbackDb = Number.isFinite(dialDb)
                    ? dialDb
                    : (Number.isFinite(cached.requestedDb) ? cached.requestedDb : 0);
                setDisplayedVolume(fallbackDb);
            }
      });
      volumeText.addEventListener("keydown", (e) => e.stopPropagation());
    }

    if (monoBtn) monoBtn.addEventListener("click", () => toggleMono(tab));
    if (normalizerCheckbox) normalizerCheckbox.addEventListener("change", () => toggleNormalizer(tab));
    if (rememberBtn) rememberBtn.addEventListener("click", () => toggleRemember(tab));

    const domain = extractRootDomain(tab.url);
    if (!domain) return;

    setInterval(() => {
        pollAudioControlState(tab).catch(() => {});
    }, 1000);
    setInterval(() => {
        pollMeterState(tab).catch(() => {});
    }, 125);

    try {
        const audioState = await refreshAudioControlState(tab);
        if (await currentTabUrl(tab) !== tab.url) {
            await syncRememberContext(tab);
            return;
        }
        const data = await storageGet({ siteSettings: {} });
        if (await currentTabUrl(tab) !== tab.url) {
            await syncRememberContext(tab);
            return;
        }
        const settingsKey = getSiteSettingsKey(data.siteSettings || {}, tab.url);
        const saved = settingsKey ? data.siteSettings[settingsKey] : null;
        if (saved) {
            if (rememberBtn && initialRememberGeneration === rememberRequestGeneration) {
                setButtonActive(rememberBtn, true);
            }
            if (!audioState) {
                if (saved.volume !== undefined &&
                    initialVolumeGeneration === volumeRequestGeneration &&
                    initialEditGeneration === volumeEditGeneration) setDisplayedVolume(saved.volume);
                if (saved.mono !== undefined && monoBtn &&
                    initialMonoGeneration === monoRequestGeneration && !cached.monoPending) {
                    setButtonActive(monoBtn, Boolean(saved.mono));
                }
                if (saved.muted !== undefined &&
                    initialMuteGeneration === muteRequestGeneration && !cached.mutePending) {
                    applyMuteButtonState(saved.muted);
                }
            }
        } else if (!audioState) {
            const volumeGeneration = volumeRequestGeneration;
            const editGeneration = volumeEditGeneration;
            tabsSendMessage(tab.id, { command: "getVolume" }, TOP_FRAME_OPTIONS).then((response) => {
                if (response && response.response !== undefined &&
                    volumeGeneration === volumeRequestGeneration &&
                    editGeneration === volumeEditGeneration) {
                    setDisplayedVolume(response.response);
                }
            }).catch(handleError);
            const monoGeneration = monoRequestGeneration;
            tabsSendMessage(tab.id, { command: "getMono" }, TOP_FRAME_OPTIONS).then((response) => {
                if (response && response.response !== undefined && monoBtn &&
                    monoGeneration === monoRequestGeneration && !cached.monoPending) {
                    setButtonActive(monoBtn, Boolean(response.response));
                }
            }).catch(handleError);
            const muteGeneration = muteRequestGeneration;
            tabsSendMessage(tab.id, { command: "getMute" }, TOP_FRAME_OPTIONS).then((response) => {
                if (response && response.response !== undefined &&
                    muteGeneration === muteRequestGeneration && !cached.mutePending) {
                    applyMuteButtonState(response.response);
                }
            }).catch(handleError);
        }
    } catch (e) {
        handleError(e);
    }
}

function initializeDial(dial, onVolumeChange) {
    let isDragging = false;
    let movedDuringDrag = false;
    let startAngle = 0;
    let currentAngle = 0;

    function getAngleFromCenter(clientX, clientY) {
        const rect = dial.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        return Math.atan2(clientY - centerY, clientX - centerX) * (180 / Math.PI);
    }

    function constrainAngleToRange(angle) {
        while (angle > 180) angle -= 360;
        while (angle < -180) angle += 360;
        return Math.max(-135, Math.min(135, angle));
    }

    function angleToVolume(angle) {
        const normalizedAngle = (angle + 135) / 270;
        return normalizeControlDb(Math.round(normalizedAngle * 64 - 32));
    }

    function updateDialFromAngle(angle, immediate = false) {
        const constrainedAngle = constrainAngleToRange(angle);
        const volume = angleToVolume(constrainedAngle);
        onVolumeChange(volume, immediate);
    }

    function handleStart(e) {
        if (e.target && e.target.closest("#volume-text")) return;
        isDragging = true;
        movedDuringDrag = false;
        const clientX = e.touches ? e.touches[0].clientX : e.clientX;
        const clientY = e.touches ? e.touches[0].clientY : e.clientY;
        const currentVolume = parseInt(dial.dataset.value || "0", 10) || 0;
        const normalizedVolume = (currentVolume + 32) / 64;
        currentAngle = normalizedVolume * 270 - 135;
        startAngle = getAngleFromCenter(clientX, clientY);
        dial.classList.add("active");
        e.preventDefault();
    }

    function handleMove(e) {
        if (!isDragging) return;
        const clientX = e.touches ? e.touches[0].clientX : e.clientX;
        const clientY = e.touches ? e.touches[0].clientY : e.clientY;
        const currentMouseAngle = getAngleFromCenter(clientX, clientY);
        let angleDiff = currentMouseAngle - startAngle;
        if (angleDiff > 180) angleDiff -= 360;
        if (angleDiff < -180) angleDiff += 360;
        if (Math.abs(angleDiff) > 0.5) movedDuringDrag = true;
        const newAngle = constrainAngleToRange(currentAngle + angleDiff);
        updateDialFromAngle(newAngle, false);
        startAngle = currentMouseAngle;
        currentAngle = newAngle;
        e.preventDefault();
    }

    function handleEnd() {
        if (!isDragging) return;
        isDragging = false;
        dial.classList.remove("active");
        if (movedDuringDrag) {
            onVolumeChange(parseInt(dial.dataset.value || "0", 10) || 0, true);
        }
    }

    function handleClick(e) {
        if (movedDuringDrag) return;
        if (e.target && e.target.closest("#volume-text")) return;
        const clientX = e.changedTouches ? e.changedTouches[0].clientX : e.clientX;
        const clientY = e.changedTouches ? e.changedTouches[0].clientY : e.clientY;
        const rect = dial.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        const distance = Math.hypot(clientX - centerX, clientY - centerY);
        if (distance < (rect.width / 2) * 0.4) {
            updateDialFromAngle(0, true);
            return;
        }
        updateDialFromAngle(Math.atan2(clientY - centerY, clientX - centerX) * (180 / Math.PI), true);
    }

    dial.addEventListener("mousedown", handleStart);
    dial.addEventListener("click", handleClick);
    document.addEventListener("mousemove", handleMove);
    document.addEventListener("mouseup", handleEnd);
    dial.addEventListener("touchstart", handleStart, { passive: false });
    document.addEventListener("touchmove", handleMove, { passive: false });
    document.addEventListener("touchend", handleEnd);

    dial.dataset.value = "0";
    updateDialRotation(dial, 0);
}
