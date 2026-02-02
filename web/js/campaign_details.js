import { API_URL, escapeHTML, showToast } from './utils.js';

const urlParams = new URLSearchParams(window.location.search);
const id = urlParams.get('id');

async function loadCampaignDetails(campaignId, silent = false) {
    if (!campaignId) return;

    try {
        const res = await fetch(`${API_URL}/batches/${campaignId}`);
        if (!res.ok) throw new Error("Not found");

        const data = await res.json();
        const campaign = data.campaign;
        const jobs = data.jobs;

        document.getElementById("campaign-detail-id").innerText = `#${campaign.id}`;
        document.getElementById("campaign-detail-id").innerText = `#${campaign.id}`;
        document.getElementById("campaign-detail-subject").innerText = campaign.subject;

        const ccContainer = document.getElementById("campaign-detail-cc-container");
        const ccSpan = document.getElementById("campaign-detail-cc");
        if (campaign.cc_emails) {
            ccSpan.innerText = campaign.cc_emails;
            ccContainer.style.display = "block";
        } else {
            ccContainer.style.display = "none";
        }

        document.getElementById("campaign-detail-body").innerHTML = campaign.body; // HTML safe from Quill

        // Stats update
        const jobsList = jobs || [];
        const sent = jobsList.filter(j => j.status === 'sent').length;
        const failed = jobsList.filter(j => j.status === 'failed').length;
        const total = jobsList.length;

        // NEW: Action buttons for scheduled campaigns
        let actionButtons = '';
        if (campaign.status === 'scheduled') {
            actionButtons = `
                <div style="margin-top: 1rem; display: flex; gap: 10px;">
                    <button onclick="window.location.href='scheduled_details.html?id=${campaign.id}&edit=true'" class="btn btn-primary" style="background-color: var(--warning); border-color: var(--warning);">
                        Edytuj zadanie
                    </button>
                    <button onclick="cancelCampaign(${campaign.id})" class="btn btn-outline warning">
                        Anuluj wysyłkę
                    </button>
                </div>
            `;
        }

        document.getElementById("campaign-detail-stats").innerHTML = `
            Utworzono: <strong>${new Date(campaign.created_at).toLocaleString()}</strong> |
            Wysłano: <span class="text-success">${sent}</span> |
            Błędy: <span class="text-danger">${failed}</span> |
            Razem: ${total} |
            Status: <strong>${campaign.status}</strong>
            ${actionButtons}
        `;

        renderJobsTable(jobs, campaign);

    } catch (err) {
        if (!silent) {
            console.error("Failed to load campaign details", err);
            showToast("Błąd ładowania szczegółów: " + err.message, "error");
        }
    }
}

// Global function for cancelling (needs import but we can attach to window for specific action)
window.cancelCampaign = (id) => {
    // We need showConfirmation but it's not exported globally yet in this file scope.
    // However, utils.js might have put it on window if we imported it in shared or similar?
    // Let's rely on standard confirm for now or better, import showConfirmation in the module.
    // We already imported showConfirmation in scheduled_details so let's import here if possible, 
    // but this file imports from utils.js which exports showConfirmation?
    // Let's check imports.
    // JS module scope...

    // Check if showConfirmation is available or fallback
    const confirmFunc = window.showConfirmation || ((t, m, cb) => { if (confirm(m)) cb(); });

    confirmFunc("Anulowanie wysyłki", "Czy na pewno chcesz anulować tą zaplanowaną wysyłkę?", async () => {
        try {
            const res = await fetch(`${API_URL}/campaigns/${id}`, { method: 'DELETE' });
            if (res.ok) {
                showToast("Anulowano kampanię", "success");
                window.location.href = 'index.html'; // Go back to dashboard/history
            } else {
                const err = await res.json().catch(() => ({}));
                showToast(err.detail || "Błąd podczas anulowania", "error");
            }
        } catch (e) {
            console.error(e);
            showToast("Błąd sieci", "error");
        }
    });
};



function getBadgeClass(status) {
    const normalized = (status || '').toLowerCase();
    switch (normalized) {
        case 'pending': return 'badge-warning';
        case 'sending':
        case 'processing': return 'badge-warning';
        case 'sent': return 'badge-success';
        case 'failed': return 'badge-failed';
        case 'cancelled': return 'badge-secondary';
        default: return 'badge-secondary';
    }
}

document.addEventListener("DOMContentLoaded", () => {
    if (id) {
        loadCampaignDetails(id);
    } else {
        alert("Brak ID kampanii");
        window.location.href = "index.html";
    }

    document.getElementById("btn-refresh-campaign").onclick = () => loadCampaignDetails(id);

    // Live update
    setInterval(() => {
        if (id) loadCampaignDetails(id, true);
    }, 2000);
});

let cachedDelayKey = null;
let cachedDelays = [];

async function fetchCampaignDelays(jobs, campaign) {
    if (!campaign || campaign.send_mode === 'at_once' || jobs.length <= 1) return [];

    // WYSIWYG: Check if jobs have initial_delay_seconds
    const hasStoredDelays = jobs.some(j => j.initial_delay_seconds !== undefined && j.initial_delay_seconds !== null);

    if (hasStoredDelays) {
        // Construct delays structure from stored values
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
        return delays;
    }

    // Fallback for old campaigns without stored delays
    const intervalMinutes = campaign.interval_minutes || 2;
    const intervalVarianceSeconds = campaign.interval_variance_seconds || 30;
    const durationMinutes = campaign.duration_minutes || 40;
    const durationVarianceSeconds = campaign.duration_variance_minutes ? campaign.duration_variance_minutes * 60 : 30;

    const delayKey = [
        jobs.length,
        campaign.send_mode || 'at_once',
        intervalMinutes,
        intervalVarianceSeconds,
        durationMinutes,
        durationVarianceSeconds
    ].join('|');

    if (delayKey === cachedDelayKey && cachedDelays.length === jobs.length) {
        return cachedDelays;
    }

    try {
        const params = new URLSearchParams({
            file_count: jobs.length,
            send_mode: campaign.send_mode || 'at_once',
            interval_minutes: intervalMinutes,
            interval_variance_seconds: intervalVarianceSeconds,
            duration_minutes: durationMinutes,
            duration_variance_seconds: durationVarianceSeconds // Backend expects seconds
        });

        const res = await fetch(`${API_URL}/calculate-delays?${params}`, { method: 'POST' });
        if (res.ok) {
            const data = await res.json();
            cachedDelayKey = delayKey;
            cachedDelays = data.delays || [];
            return cachedDelays;
        }
    } catch (e) {
        console.error("Delay fetch error", e);
    }
    return [];
}

function parseDateSafe(value) {
    if (!value) return null;
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    return d;
}

function buildScheduleTimes(jobs, campaign, delays) {
    const baseStart = parseDateSafe(campaign?.scheduled_for) || parseDateSafe(campaign?.created_at);
    return jobs.map((job, idx) => {
        const explicit = parseDateSafe(job.scheduled_send_at);
        if (explicit) return explicit;
        const delayInfo = delays?.[idx];
        if (baseStart && delayInfo && typeof delayInfo.delay_seconds === 'number') {
            return new Date(baseStart.getTime() + delayInfo.delay_seconds * 1000);
        }
        if (baseStart && campaign?.send_mode === 'at_once') {
            return baseStart;
        }
        if (baseStart && idx === 0) {
            return baseStart;
        }
        return null;
    });
}

function computeActiveIndices(jobs, scheduleTimes) {
    const now = new Date();
    const activeStatuses = new Set(['sending', 'processing']);
    const pendingStatuses = new Set(['pending', 'scheduled']);

    let activeJobIndex = -1;
    for (let i = 0; i < jobs.length; i++) {
        const status = (jobs[i].status || '').toLowerCase();
        if (activeStatuses.has(status)) {
            activeJobIndex = i;
            break;
        }
    }

    if (activeJobIndex === -1) {
        for (let i = 0; i < jobs.length; i++) {
            const status = (jobs[i].status || '').toLowerCase();
            if (!pendingStatuses.has(status)) continue;
            const target = scheduleTimes[i];
            if (!target || target <= now) {
                activeJobIndex = i;
                break;
            }
        }
    }

    let activeDelayIndex = -1;
    if (activeJobIndex === -1) {
        let nextPendingIndex = -1;
        for (let i = 0; i < jobs.length; i++) {
            const status = (jobs[i].status || '').toLowerCase();
            if (pendingStatuses.has(status)) {
                nextPendingIndex = i;
                break;
            }
        }
        if (nextPendingIndex > 0) {
            activeDelayIndex = nextPendingIndex - 1;
        }
    }

    return { activeJobIndex, activeDelayIndex };
}

async function renderJobsTable(jobs, campaign) {
    const container = document.getElementById("campaign-file-list-container");
    if (!jobs || jobs.length === 0) {
        container.innerHTML = "<p>Brak zadań.</p>";
        return;
    }

    const delays = await fetchCampaignDelays(jobs, campaign);
    const scheduleTimes = buildScheduleTimes(jobs, campaign, delays);
    const { activeJobIndex, activeDelayIndex } = computeActiveIndices(jobs, scheduleTimes);

    let html = '<table class="file-list-table"><tbody>';

    jobs.forEach((job, idx) => {
        const filename = job.file_path ? job.file_path.split('/').pop() : '-';

        let statusBadge = `<span class="badge ${getBadgeClass(job.status)}">${job.status}</span>`;
        if (job.status === 'failed' && job.last_error) {
            statusBadge += ` <span class="text-danger" style="font-size:0.8em">(${escapeHTML(job.last_error)})</span>`;
        }

        const statusNormalized = (job.status || '').toLowerCase();
        const sentTime = job.sent_at ? new Date(job.sent_at).toLocaleString() : '';
        const plannedTime = scheduleTimes[idx];
        const plannedLabel = plannedTime ? `Plan: ${plannedTime.toLocaleTimeString()}` : '';
        let actionLabel = sentTime ? `Wysłano: ${sentTime}` : plannedLabel;
        if (!sentTime && (statusNormalized === 'sending' || statusNormalized === 'processing')) {
            actionLabel = "Wysyłanie...";
        }
        const isRowActive = (idx === activeJobIndex) ? 'active-job-row' : '';

        html += `
        <tr class="${isRowActive}" id="job-row-${job.id}">
            <td class="col-name">
                <div class="file-name-wrapper">
                     <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16" style="flex-shrink:0;">
                        <path d="M14 14V4.5L9.5 0H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2zM9.5 3A1.5 1.5 0 0 0 11 4.5h2V14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1h5.5v2z"/>
                    </svg>
                    <span title="${escapeHTML(filename)}">${escapeHTML(filename)}</span>
                    <span class="ms-2">${statusBadge}</span>
                </div>
            </td>
            <td class="col-email">
                ${escapeHTML(job.to_email)}
            </td>
            <td class="col-action" style="white-space:nowrap; font-size: 0.8em; color: #666;">
                ${actionLabel || ''}
            </td>
        </tr>`;

        if (campaign.send_mode !== 'at_once' && idx < jobs.length - 1) {
            const nextIdx = idx + 1;
            const delayInfo = delays[nextIdx] || {};
            const waitSeconds = delayInfo.wait_from_previous || 0;
            const waitMin = Math.floor(waitSeconds / 60);
            const waitSec = waitSeconds % 60;
            const delayDisplay = `${waitMin}:${String(waitSec).padStart(2, '0')}`;

            const targetDate = scheduleTimes[nextIdx];
            const targetTime = targetDate ? targetDate.toISOString() : '';

            // Highlight IF this is the active waiting row
            const isActiveSeparator = (idx === activeDelayIndex);

            html += `
            <tr class="delay-separator-row ${isActiveSeparator ? 'active-delay-row' : ''}">
                <td colspan="3" class="delay-separator-cell">
                    <div class="delay-content">
                        <span class="delay-icon">⏱</span>
                        <span class="delay-label">Czekaj</span>
                        <span class="delay-time" data-target="${targetTime}">${delayDisplay}</span>
                        <span class="delay-unit">(min:sek)</span>
                    </div>
                </td>
            </tr>`;
        }
    });

    html += '</tbody></table>';
    container.innerHTML = html;

    startLiveCountdowns();
}

// Live Countdown Logic for Details View
let activeCountdownInterval = null;

function startLiveCountdowns() {
    if (activeCountdownInterval) clearInterval(activeCountdownInterval);
    updateActiveCountdowns();
    activeCountdownInterval = setInterval(updateActiveCountdowns, 1000);
}

function updateActiveCountdowns() {
    // Only select the delay-time inside the ACTIVE row
    const cells = document.querySelectorAll('.active-delay-row .delay-time[data-target]');
    if (cells.length === 0) return;

    const now = new Date();

    cells.forEach(cell => {
        const targetStr = cell.dataset.target;
        if (!targetStr) return;

        const target = new Date(targetStr);
        const diff = target - now;

        // If diff is positive and reasonably small, show countdown
        if (diff > 0 && diff < 1000 * 60 * 60 * 24) {
            cell.classList.add('active-timer');

            // Format mm:ss or hh:mm:ss
            const hours = Math.floor(diff / (1000 * 60 * 60));
            const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
            const seconds = Math.floor((diff % (1000 * 60)) / 1000);

            let timeText = '';
            if (hours > 0) {
                timeText = `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
            } else {
                timeText = `${minutes}:${String(seconds).padStart(2, '0')}`;
            }

            cell.innerText = timeText;
        } else if (diff <= 0) {
            // Countdown finished.
            cell.innerText = "0:00";
            cell.classList.remove('active-timer');

            // Trigger refresh immediately to show state change (Processing/Sent)
            // Use a flag to prevent spamming refresh every second if the backend is slow
            if (!cell.dataset.refreshTriggered) {
                cell.dataset.refreshTriggered = "true";
                console.log("Countdown finished, triggering refresh...");
                // Small delay to allow backend to pick up the job
                setTimeout(() => loadCampaignDetails(id, true), 1000);
            }
        }
    });
}
