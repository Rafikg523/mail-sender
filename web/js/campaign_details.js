import { API_URL, escapeHTML, showToast, showConfirmation } from './utils.js';

let currentId = null;
let currentParams = null;
let isActive = false;
let cleanupTasks = [];
let statePollInterval = null;

let campaign = null;
let jobs = [];
let campaignState = null;
let waitUntilTs = null;
let eventSource = null;
let cachedDelays = [];
let delayFetchTimeout = null;
let serverOffsetMs = 0;
let countdownSyncTimer = null;
let lastCountdownSeconds = null;
let countdownSynced = false;
let countdownSyncInFlight = false;
let countdownSamples = [];
let timeAnchorServerMs = 0;
let timeAnchorPerfMs = 0;
let correctionRemainingMs = 0;
let waitTimerRaf = null;

function addCleanup(task) {
    cleanupTasks.push(task);
}

function addGlobalListener(target, event, handler, options) {
    if (!target || !target.addEventListener) return;
    target.addEventListener(event, handler, options);
    addCleanup(() => target.removeEventListener(event, handler, options));
}

function runCleanup() {
    cleanupTasks.forEach(task => {
        try {
            task();
        } catch (err) {
            console.error("Cleanup failed", err);
        }
    });
    cleanupTasks = [];
}

function navigateTo(url) {
    if (window.appNavigate) {
        window.appNavigate(url);
        return;
    }
    window.location.href = url;
}

const RUNNING_STATUSES = new Set(['running', 'processing', 'sending']);
const PAUSED_STATUSES = new Set(['paused']);

function getServerNowMs() {
    if (timeAnchorServerMs && timeAnchorPerfMs) {
        return timeAnchorServerMs + (performance.now() - timeAnchorPerfMs);
    }
    return Date.now() + serverOffsetMs;
}

async function loadCampaignDetails(campaignId, silent = false) {
    if (!campaignId) return;

    try {
        const res = await fetch(`${API_URL}/batches/${campaignId}`);
        if (!res.ok) throw new Error("Not found");

        const data = await res.json();
        if (!isActive) return;
        campaign = data.campaign;
        jobs = data.jobs || [];

        renderCampaignMeta();
        requestDelayUpdate();
        renderJobsTable();
    } catch (err) {
        if (!silent) {
            console.error("Failed to load campaign details", err);
            showToast("Błąd ładowania szczegółów: " + err.message, "error");
        }
    }
}

function requestDelayUpdate() {
    if (delayFetchTimeout) clearTimeout(delayFetchTimeout);
    delayFetchTimeout = setTimeout(fetchCampaignDelays, 150);
}

async function fetchCampaignDelays() {
    if (!isActive) return;
    if (!campaign || !jobs || jobs.length <= 1) {
        cachedDelays = [];
        renderJobsTable();
        return;
    }

    const mode = (campaign.send_mode || 'at_once').toLowerCase();
    if (mode === 'at_once') {
        cachedDelays = [];
        renderJobsTable();
        return;
    }

    const hasStoredDelays = jobs.some(j => j.initial_delay_seconds !== undefined && j.initial_delay_seconds !== null);
    if (hasStoredDelays) {
        const delays = [];
        let prevSeconds = 0;
        jobs.forEach((j, idx) => {
            const sec = j.initial_delay_seconds || 0;
            const wait = idx > 0 ? (sec - prevSeconds) : 0;
            prevSeconds = sec;
            const m = Math.floor(sec / 60);
            const s = sec % 60;
            delays.push({
                index: idx,
                delay_seconds: sec,
                delay_formatted: `${m}:${String(s).padStart(2, '0')}`,
                wait_from_previous: wait
            });
        });
        cachedDelays = delays;
        renderJobsTable();
        return;
    }

    try {
        const params = new URLSearchParams({
            file_count: jobs.length,
            send_mode: mode,
            interval_minutes: campaign.interval_minutes || 2,
            interval_variance_seconds: campaign.interval_variance_seconds || 30,
            duration_minutes: campaign.duration_minutes || 40,
            duration_variance_seconds: campaign.duration_variance_minutes || 30
        });
        const res = await fetch(`${API_URL}/calculate-delays?${params}`, { method: 'POST' });
        if (res.ok) {
            const data = await res.json();
            cachedDelays = data.delays || [];
            renderJobsTable();
            return;
        }
    } catch (e) {
        console.error('Delay fetch error', e);
    }

    cachedDelays = [];
    renderJobsTable();
}

async function loadCampaignState(campaignId) {
    try {
        const res = await fetch(`${API_URL}/campaigns/${campaignId}/state`);
        if (!res.ok) return;
        const state = await res.json();
        if (!isActive) return;
        setState(state, true);
    } catch (e) {
        console.error("State fetch failed", e);
    }
}

async function fetchCountdownSample() {
    const t0 = performance.now();
    const res = await fetch(`${API_URL}/countdown?campaign_id=${currentId}`);
    const t1 = performance.now();
    if (!res.ok) return null;
    const data = await res.json();
    return {
        endsAt: Number(data.endsAt) || 0,
        serverNow: Number(data.serverNow) || 0,
        status: data.status,
        rtt: t1 - t0,
        receivePerfMs: t1
    };
}

async function syncCountdown() {
    if (!isActive || !currentId) return;
    if (countdownSyncInFlight) return;
    countdownSyncInFlight = true;
    try {
        const sample = await fetchCountdownSample();
        if (!sample) return;

        countdownSamples.push(sample);
        if (countdownSamples.length > 3) {
            countdownSamples.shift();
        }

        const best = countdownSamples.slice().sort((a, b) => a.rtt - b.rtt)[0];
        const nowPerf = performance.now();
        const sampleAgeMs = Math.max(0, nowPerf - best.receivePerfMs);
        const bestServerNowAtClient = best.serverNow + best.rtt / 2 + sampleAgeMs;
        if (!timeAnchorServerMs || !timeAnchorPerfMs) {
            timeAnchorServerMs = bestServerNowAtClient;
            timeAnchorPerfMs = nowPerf;
            correctionRemainingMs = 0;
        } else {
            const currentEstimate = timeAnchorServerMs + (nowPerf - timeAnchorPerfMs);
            const error = bestServerNowAtClient - currentEstimate;
            correctionRemainingMs += error;
        }
        serverOffsetMs = bestServerNowAtClient - Date.now();

        const previousWait = waitUntilTs;
        const latestEndsAt = sample.endsAt;
        waitUntilTs = latestEndsAt > 0 ? latestEndsAt : null;
        countdownSynced = true;
        updateWaitCountdown();
        if (waitUntilTs !== previousWait) {
            renderJobsTable();
        }
    } finally {
        countdownSyncInFlight = false;
    }
}

function formatDateTime(value) {
    if (!value) return '-';
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? '-' : parsed.toLocaleString();
}

function getCampaignDetailsElements() {
    const elements = {
        detailId: document.getElementById("campaign-detail-id"),
        subject: document.getElementById("campaign-detail-subject"),
        createdAt: document.getElementById("campaign-detail-created-at"),
        ccContainer: document.getElementById("campaign-detail-cc-container"),
        cc: document.getElementById("campaign-detail-cc"),
        body: document.getElementById("campaign-detail-body"),
        statusBadge: document.getElementById("campaign-detail-status-badge"),
        statusSpinner: document.getElementById("campaign-detail-status-spinner"),
        statSent: document.getElementById("campaign-stat-sent"),
        statFailed: document.getElementById("campaign-stat-failed"),
        statTotal: document.getElementById("campaign-stat-total"),
        jobsContainer: document.getElementById("campaign-file-list-container")
    };

    const missingRequired = Object.entries(elements)
        .filter(([, value]) => !value)
        .map(([key]) => key);

    if (missingRequired.length > 0) {
        console.warn("Campaign details DOM is incomplete", { missingRequired });
        return null;
    }

    return elements;
}

function getCampaignStatusMeta(status) {
    const rawLabel = String(status || '').trim();
    const normalized = rawLabel.toLowerCase();

    switch (normalized) {
        case 'scheduled':
            return { label: 'Zaplanowana', badgeClass: 'badge-warning', showSpinner: false };
        case 'queued':
            return { label: 'W kolejce', badgeClass: 'badge-warning', showSpinner: false };
        case 'running':
        case 'processing':
        case 'sending':
            return { label: 'Wysyłanie', badgeClass: 'badge-success', showSpinner: true };
        case 'paused':
            return { label: 'Wstrzymana', badgeClass: 'badge-secondary', showSpinner: false };
        case 'done':
            return { label: 'Zakończona', badgeClass: 'badge-success', showSpinner: false };
        case 'cancelled':
            return { label: 'Anulowana', badgeClass: 'badge-secondary', showSpinner: false };
        case 'failed':
            return { label: 'Błąd', badgeClass: 'badge-failed', showSpinner: false };
        default:
            return {
                label: rawLabel || '-',
                badgeClass: rawLabel ? 'badge-pending' : 'badge-secondary',
                showSpinner: false
            };
    }
}

function renderCampaignMeta() {
    if (!campaign) return;
    const elements = getCampaignDetailsElements();
    if (!elements) return;

    elements.detailId.innerText = `#${campaign.id}`;
    elements.subject.innerText = campaign.subject || 'Bez tematu';
    elements.createdAt.innerText = formatDateTime(campaign.created_at);

    if (campaign.cc_emails) {
        elements.cc.innerText = campaign.cc_emails;
        elements.ccContainer.style.display = "flex";
    } else {
        elements.ccContainer.style.display = "none";
    }

    elements.body.innerHTML = campaign.body || '';

    const sent = jobs.filter(j => j.status === 'sent').length;
    const failed = jobs.filter(j => j.status === 'failed').length;
    const total = jobs.length;
    const statusLabel = campaignState?.status || campaign.status;
    const statusMeta = getCampaignStatusMeta(statusLabel);

    elements.statusBadge.className = `badge ${statusMeta.badgeClass}`;
    elements.statusBadge.innerText = statusMeta.label;
    elements.statusSpinner.classList.toggle('hidden', !statusMeta.showSpinner);

    elements.statSent.innerText = String(sent);
    elements.statFailed.innerText = String(failed);
    elements.statTotal.innerText = String(total);
}

function getBadgeClass(status) {
    const normalized = (status || '').toLowerCase();
    switch (normalized) {
        case 'queued': return 'badge-warning';
        case 'sending': return 'badge-warning';
        case 'sent': return 'badge-success';
        case 'failed': return 'badge-failed';
        case 'cancelled': return 'badge-secondary';
        default: return 'badge-secondary';
    }
}

function getDelaySeconds() {
    if (!campaign) return 0;
    const mode = (campaign.send_mode || 'at_once').toLowerCase();
    if (mode === 'at_once') return 0;
    const baseDelay = campaign.delay_seconds ?? 0;
    return parseInt(baseDelay);
}

function formatSeconds(totalSeconds) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function computeActiveDelayIndex() {
    if (!campaignState || campaignState.phase !== 'waiting') return -1;
    const pendingStatuses = new Set(['queued', 'pending', 'sending']);
    const nextIndex = jobs.findIndex(j => pendingStatuses.has((j.status || '').toLowerCase()));
    if (nextIndex > 0) return nextIndex - 1;
    return -1;
}

function renderJobsTable() {
    const elements = getCampaignDetailsElements();
    if (!elements) return;
    const container = elements.jobsContainer;
    if (!jobs || jobs.length === 0) {
        container.innerHTML = "<p>Brak zadań.</p>";
        return;
    }

    const activeId = campaignState?.current_email_id ? parseInt(campaignState.current_email_id) : null;
    const delaySeconds = getDelaySeconds();
    const activeDelayIndex = computeActiveDelayIndex();
    const showDelayRows = (cachedDelays && cachedDelays.length > 0) ||
        (delaySeconds > 0 && (campaign?.send_mode || 'at_once').toLowerCase() !== 'at_once');

    let html = `
        <table class="file-list-table">
            <thead>
                <tr>
                    <th class="col-name">Plik</th>
                    <th class="col-email">Odbiorca</th>
                    <th class="col-action">Wysłano</th>
                </tr>
            </thead>
            <tbody>`;

    jobs.forEach((job, idx) => {
        const filename = job.file_path ? job.file_path.split('/').pop() : '-';
        const downloadUrl = (job.id && job.file_path) ? `${API_URL}/download/${job.id}` : '';
        const normalizedJobStatus = (job.status || '').toLowerCase();
        let statusBadge = `<span class="badge ${getBadgeClass(job.status)}">${escapeHTML(job.status)}</span>`;
        if (normalizedJobStatus === 'sending') {
            statusBadge += '<span class="inline-spinner warning" title="Wysyłanie" aria-label="Wysyłanie"></span>';
        }
        if (job.status === 'failed' && job.last_error) {
            statusBadge += ` <span class="text-danger" style="font-size:0.8em">(${escapeHTML(job.last_error)})</span>`;
        }

        const isRowActive = (job.status === 'sending' || (activeId && job.id === activeId)) ? 'active-job-row' : '';
        const sentTime = job.sent_at ? new Date(job.sent_at).toLocaleString() : '';

        html += `
        <tr class="${isRowActive}" id="job-row-${job.id}">
            <td class="col-name">
                <div class="file-name-wrapper">
                    <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16" style="flex-shrink:0;">
                        <path d="M14 14V4.5L9.5 0H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2zM9.5 3A1.5 1.5 0 0 0 11 4.5h2V14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1h5.5v2z"/>
                    </svg>
                    <span title="${escapeHTML(filename)}">${escapeHTML(filename)}</span>
                    ${downloadUrl ? `
                    <a
                        href="${downloadUrl}"
                        class="file-download-link"
                        title="Pobierz plik"
                        aria-label="Pobierz plik ${escapeHTML(filename)}"
                        download
                    >
                        <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true">
                            <path d="M.5 9.9a.5.5 0 0 1 .5.5v2.1a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-2.1a.5.5 0 0 1 1 0v2.1A2 2 0 0 1 14 14.5H2a2 2 0 0 1-2-2v-2.1a.5.5 0 0 1 .5-.5"/>
                            <path d="M7.646 10.854a.5.5 0 0 0 .708 0l3-3a.5.5 0 0 0-.708-.708L8.5 9.293V1.5a.5.5 0 0 0-1 0v7.793L5.354 7.146a.5.5 0 1 0-.708.708z"/>
                        </svg>
                    </a>` : ''}
                    <span class="ms-2">${statusBadge}</span>
                </div>
            </td>
            <td class="col-email">
                ${escapeHTML(job.to_email)}
            </td>
            <td class="col-action" style="white-space:nowrap; font-size: 0.8em; color: #666;">
                ${sentTime ? `Wysłano: ${sentTime}` : ''}
            </td>
        </tr>`;

        if (showDelayRows && idx < jobs.length - 1) {
            const isActiveDelay = idx === activeDelayIndex;
            const targetMs = isActiveDelay && waitUntilTs ? String(waitUntilTs) : '';
            const delayInfo = cachedDelays[idx + 1] || {};
            const waitSeconds = delayInfo.wait_from_previous || delaySeconds;
            let delayDisplay = formatSeconds(waitSeconds);
            if (isActiveDelay && waitUntilTs) {
                const remaining = Math.max(0, Math.ceil((waitUntilTs - getServerNowMs()) / 1000));
                delayDisplay = formatSeconds(remaining);
            }

            html += `
            <tr class="delay-separator-row ${isActiveDelay ? 'active-delay-row' : ''}">
                <td colspan="3" class="delay-separator-cell">
                    <div class="delay-content">
                        <span class="delay-icon">⏱</span>
                        <span class="delay-label">Czekaj</span>
                        <span class="delay-time" data-target-ms="${targetMs}">${delayDisplay}</span>
                        <span class="delay-unit">(min:sek)</span>
                    </div>
                </td>
            </tr>`;
        }
    });

    html += '</tbody></table>';
    container.innerHTML = html;
}

function setState(state, fromPoll = false) {
    campaignState = state;
    const status = (state?.status || campaign?.status || '-');
    const normalizedStatus = status.toLowerCase();
    const isRunning = RUNNING_STATUSES.has(normalizedStatus);
    const isPaused = PAUSED_STATUSES.has(normalizedStatus);
    const cancelBtn = document.getElementById("btn-cancel-campaign");
    const pauseBtn = document.getElementById("btn-pause-campaign");
    const resumeBtn = document.getElementById("btn-resume-campaign");
    const editScheduledBtn = document.getElementById("btn-edit-scheduled");

    if (cancelBtn) {
        cancelBtn.classList.toggle('hidden', normalizedStatus === 'done' || normalizedStatus === 'cancelled');
    }
    if (pauseBtn) {
        pauseBtn.classList.toggle('hidden', !isRunning);
    }
    if (resumeBtn) {
        resumeBtn.classList.toggle('hidden', !isPaused);
    }
    if (editScheduledBtn) {
        editScheduledBtn.classList.toggle('hidden', normalizedStatus !== 'scheduled');
    }

    const nextWait = state?.wait_until_ts ? parseInt(state.wait_until_ts) : null;
    const nowMs = getServerNowMs();
    const waitExpired = waitUntilTs && waitUntilTs <= nowMs;
    if ((!waitUntilTs || waitExpired) && nextWait) {
        waitUntilTs = nextWait;
    }
    if (!fromPoll || !countdownSynced) {
        updateWaitCountdown();
    }
    renderCampaignMeta();
    if (!fromPoll) {
        renderJobsTable();
    }
}

function updateWaitCountdown() {
    if (correctionRemainingMs) {
        const maxStepPerFrame = 8; // ms, smooth slew
        const step = Math.max(-maxStepPerFrame, Math.min(maxStepPerFrame, correctionRemainingMs));
        timeAnchorServerMs += step;
        correctionRemainingMs -= step;
    }

    const now = getServerNowMs();
    const el = document.getElementById("campaign-wait-timer");
    if (!waitUntilTs || waitUntilTs <= now) {
        if (el) {
            el.innerText = "Przerwa: -";
        }
        lastCountdownSeconds = null;
        updateDelayCountdowns();
        return;
    }

    const diff = waitUntilTs - now;
    const secondsTotal = Math.max(0, Math.ceil(diff / 1000));
    if (lastCountdownSeconds !== secondsTotal) {
        lastCountdownSeconds = secondsTotal;
        const minutes = Math.floor(secondsTotal / 60);
        const seconds = secondsTotal % 60;
        if (el) {
            el.innerText = `Przerwa: ${minutes}:${String(seconds).padStart(2, '0')}`;
        }
    }

    updateDelayCountdowns();
}

function startWaitTimer() {
    if (waitTimerRaf) cancelAnimationFrame(waitTimerRaf);
    const tick = () => {
        updateWaitCountdown();
        waitTimerRaf = requestAnimationFrame(tick);
    };
    tick();
}

function updateDelayCountdowns() {
    const cells = document.querySelectorAll('.delay-time[data-target-ms]');
    if (!cells.length) return;

    const nowMs = getServerNowMs();
    cells.forEach(cell => {
        const targetMs = parseInt(cell.dataset.targetMs, 10);
        if (!targetMs) return;
        const diff = targetMs - nowMs;
        if (diff <= 0) {
            cell.innerText = "0:00";
            return;
        }
        const secondsTotal = Math.max(0, Math.ceil(diff / 1000));
        const minutes = Math.floor(secondsTotal / 60);
        const seconds = secondsTotal % 60;
        cell.innerText = `${minutes}:${String(seconds).padStart(2, '0')}`;
    });
}

function appendEventLog(eventData) {
    return;
}

function handleEvent(eventData) {
    switch (eventData.type) {
        case 'campaign_started':
        case 'campaign_paused':
        case 'campaign_resumed':
        case 'campaign_cancelled':
        case 'campaign_done':
            if (campaignState) {
                const statusMap = {
                    campaign_started: 'running',
                    campaign_paused: 'paused',
                    campaign_resumed: 'running',
                    campaign_cancelled: 'cancelled',
                    campaign_done: 'done'
                };
                campaignState.status = statusMap[eventData.type] || campaignState.status;
                if (eventData.type === 'campaign_done' || eventData.type === 'campaign_cancelled') {
                    waitUntilTs = null;
                }
                setState(campaignState);
            }
            break;
        case 'email_sending':
            updateJobStatus(eventData.email_id, 'sending');
            if (campaignState) {
                campaignState.current_email_id = String(eventData.email_id || '');
                campaignState.phase = 'sending';
                setState(campaignState);
            }
            break;
        case 'email_sent':
            updateJobStatus(
                eventData.email_id,
                'sent',
                eventData.payload?.sent_at || new Date().toISOString()
            );
            if (campaignState) {
                campaignState.current_email_id = '';
                campaignState.phase = 'idle';
                setState(campaignState);
            }
            break;
        case 'email_failed':
            updateJobStatus(eventData.email_id, 'failed');
            if (campaignState) {
                campaignState.current_email_id = '';
                setState(campaignState);
            }
            break;
        case 'wait_started':
            if (eventData.payload?.wait_until_ts) {
                waitUntilTs = parseInt(eventData.payload.wait_until_ts, 10);
                startWaitTimer();
            }
            if (campaignState) {
                campaignState.phase = 'waiting';
                campaignState.current_email_id = '';
                setState(campaignState);
            }
            break;
        case 'email_retry_scheduled':
            if (eventData.payload?.wait_until_ts) {
                waitUntilTs = parseInt(eventData.payload.wait_until_ts, 10);
                startWaitTimer();
            }
            if (campaignState) {
                campaignState.phase = 'waiting';
                setState(campaignState);
            }
            break;
        case 'delay_updated':
            break;
        case 'recipients_added':
        case 'recipient_removed':
            if (currentId) {
                loadCampaignDetails(currentId, true);
            }
            break;
        default:
            break;
    }
}

function updateJobStatus(emailId, status, sentAt = null) {
    if (!emailId) return;
    const numericId = parseInt(emailId);
    const job = jobs.find(j => j.id === numericId);
    if (job) {
        job.status = status;
        if (sentAt) {
            job.sent_at = sentAt;
        }
    }
    renderJobsTable();
}

function initEventStream() {
    if (!currentId) return;
    if (eventSource) eventSource.close();
    eventSource = new EventSource(`${API_URL}/campaigns/${currentId}/events`);

    eventSource.onmessage = (e) => {
        try {
            const data = JSON.parse(e.data);
            handleEvent(data);
        } catch (err) {
            console.error("Event parse error", err);
        }
    };

    eventSource.onerror = (e) => {
        console.error("EventSource error", e);
    };
}

async function cancelCampaign() {
    showConfirmation("Anulowanie wysyłki", "Czy na pewno chcesz anulować tą wysyłkę?", async () => {
        try {
            const res = await fetch(`${API_URL}/campaigns/${currentId}`, { method: 'DELETE' });
            if (res.ok) {
                showToast("Anulowano kampanię", "success");
                window.dispatchEvent(new CustomEvent('notifications:refresh', {
                    detail: { reason: 'campaign_cancelled', campaignId: currentId }
                }));
            } else {
                const err = await res.json().catch(() => ({}));
                showToast(err.detail || "Błąd podczas anulowania", "error");
            }
        } catch (e) {
            showToast("Błąd sieci", "error");
        }
    });
}

async function pauseCampaign() {
    const button = document.getElementById("btn-pause-campaign");
    if (button) button.disabled = true;
    try {
        const res = await fetch(`${API_URL}/campaigns/${currentId}/pause`, { method: 'POST' });
        if (res.ok) {
            showToast("Wstrzymano kampanię", "success");
            window.dispatchEvent(new CustomEvent('notifications:refresh', {
                detail: { reason: 'campaign_paused', campaignId: currentId }
            }));
            loadCampaignState(currentId);
            return;
        }
        const err = await res.json().catch(() => ({}));
        showToast(err.detail || "Błąd podczas wstrzymania", "error");
    } catch (e) {
        showToast("Błąd sieci", "error");
    } finally {
        if (button) button.disabled = false;
    }
}

async function resumeCampaign() {
    const button = document.getElementById("btn-resume-campaign");
    if (button) button.disabled = true;
    try {
        const res = await fetch(`${API_URL}/campaigns/${currentId}/resume`, { method: 'POST' });
        if (res.ok) {
            showToast("Wznowiono kampanię", "success");
            window.dispatchEvent(new CustomEvent('notifications:refresh', {
                detail: { reason: 'campaign_resumed', campaignId: currentId }
            }));
            loadCampaignState(currentId);
            return;
        }
        const err = await res.json().catch(() => ({}));
        showToast(err.detail || "Błąd podczas wznawiania", "error");
    } catch (e) {
        showToast("Błąd sieci", "error");
    } finally {
        if (button) button.disabled = false;
    }
}

export async function init() {
    isActive = true;
    currentParams = new URLSearchParams(window.location.search);
    currentId = currentParams.get('id');

    campaign = null;
    jobs = [];
    campaignState = null;
    waitUntilTs = null;
    cachedDelays = [];
    delayFetchTimeout = null;
    serverOffsetMs = 0;
    lastCountdownSeconds = null;
    countdownSynced = false;
    countdownSyncInFlight = false;
    countdownSamples = [];
    timeAnchorServerMs = 0;
    timeAnchorPerfMs = 0;
    correctionRemainingMs = 0;

    if (!currentId) {
        alert("Brak ID kampanii");
        navigateTo("index.html");
        return;
    }

    loadCampaignDetails(currentId);
    loadCampaignState(currentId);
    initEventStream();
    syncCountdown().finally(() => {
        startWaitTimer();
    });
    if (countdownSyncTimer) clearInterval(countdownSyncTimer);
    countdownSyncTimer = setInterval(syncCountdown, 10000);

    const refreshBtn = document.getElementById("btn-refresh-campaign");
    if (refreshBtn) {
        refreshBtn.onclick = () => {
            loadCampaignDetails(currentId);
            loadCampaignState(currentId);
        };
    }

    const cancelBtn = document.getElementById("btn-cancel-campaign");
    if (cancelBtn) cancelBtn.onclick = cancelCampaign;
    const pauseBtn = document.getElementById("btn-pause-campaign");
    if (pauseBtn) pauseBtn.onclick = pauseCampaign;
    const resumeBtn = document.getElementById("btn-resume-campaign");
    if (resumeBtn) resumeBtn.onclick = resumeCampaign;
    const editBtn = document.getElementById("btn-edit-scheduled");
    if (editBtn) {
        editBtn.onclick = () => {
            navigateTo(`scheduled_details.html?id=${currentId}`);
        };
    }

    // Fallback polling in case SSE is delayed
    statePollInterval = setInterval(() => {
        loadCampaignState(currentId);
    }, 2000);

    addGlobalListener(document, "visibilitychange", () => {
        if (!document.hidden) {
            syncCountdown();
        }
    });
}

export function destroy() {
    isActive = false;
    if (eventSource) {
        eventSource.close();
        eventSource = null;
    }
    if (countdownSyncTimer) {
        clearInterval(countdownSyncTimer);
        countdownSyncTimer = null;
    }
    if (statePollInterval) {
        clearInterval(statePollInterval);
        statePollInterval = null;
    }
    if (delayFetchTimeout) {
        clearTimeout(delayFetchTimeout);
        delayFetchTimeout = null;
    }
    if (waitTimerRaf) {
        cancelAnimationFrame(waitTimerRaf);
        waitTimerRaf = null;
    }
    runCleanup();
}
