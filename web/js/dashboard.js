import { API_URL, escapeHTML } from './utils.js';

const runningStatuses = new Set(['running', 'processing', 'sending']);
const pausedStatuses = new Set(['paused']);
const DASHBOARD_REFRESH_INTERVAL_MS = 5000;
const NOTIFICATIONS_REFRESH_EVENT = "notifications:refresh";
const EXECUTED_PAGE_SIZE = 10;

let countdownInterval = null;
let dashboardRefreshInterval = null;
let refreshInFlight = false;
let refreshQueued = false;
let isActive = false;

let executedCampaigns = [];
let executedPage = 1;
let executedTotalPages = 1;

let executedTbody = null;
let executedPagination = null;
let executedPagePrevBtn = null;
let executedPageNextBtn = null;
let executedPageInput = null;
let executedPageTotal = null;

let onExecutedPrevClick = null;
let onExecutedNextClick = null;
let onExecutedPageChange = null;
let onExecutedPageKeydown = null;

function clampNumber(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

function resolveExecutedPaginationElements() {
    executedTbody = document.querySelector("#executed-campaigns-table tbody");
    executedPagination = document.getElementById("executed-pagination");
    executedPagePrevBtn = document.getElementById("executed-page-prev");
    executedPageNextBtn = document.getElementById("executed-page-next");
    executedPageInput = document.getElementById("executed-page-input");
    executedPageTotal = document.getElementById("executed-page-total");
}

function renderExecutedTable() {
    if (!executedTbody) resolveExecutedPaginationElements();
    if (!executedTbody) return;

    if (executedCampaigns.length === 0) {
        executedTbody.innerHTML = `<tr><td colspan="6" class="text-center text-muted">Brak historii wiadomości.</td></tr>`;
        return;
    }

    const startIndex = (executedPage - 1) * EXECUTED_PAGE_SIZE;
    const items = executedCampaigns.slice(startIndex, startIndex + EXECUTED_PAGE_SIZE);

    executedTbody.innerHTML = items.map(c => `
      <tr onclick="window.appNavigate('campaign_details.html?id=${c.id}')" style="cursor: pointer; transition: background 0.2s;" onmouseover="this.style.background='var(--bg)'" onmouseout="this.style.background='transparent'">
        <td>${c.id}</td>
        <td>${escapeHTML(c.subject)}</td>
        <td>${new Date(c.created_at).toLocaleString()}</td>
        <td><span class="badge badge-success">${c.sent_jobs}</span></td>
        <td><span class="badge badge-failed">${c.failed_jobs}</span></td>
        <td>${c.total_jobs}</td>
      </tr>
    `).join("");
}

function renderExecutedPaginationControls() {
    if (!executedPagination) resolveExecutedPaginationElements();
    if (!executedPagination || !executedPagePrevBtn || !executedPageNextBtn || !executedPageInput || !executedPageTotal) return;

    const hasData = executedCampaigns.length > 0;
    executedPagination.classList.toggle("hidden", !hasData);
    if (!hasData) return;

    executedPagePrevBtn.disabled = executedPage <= 1;
    executedPageNextBtn.disabled = executedPage >= executedTotalPages;

    executedPageInput.min = "1";
    executedPageInput.max = String(executedTotalPages);
    if (document.activeElement !== executedPageInput) {
        executedPageInput.value = String(executedPage);
    }
    executedPageTotal.innerText = `z ${executedTotalPages}`;
}

function refreshExecutedView() {
    executedTotalPages = Math.max(1, Math.ceil(executedCampaigns.length / EXECUTED_PAGE_SIZE));
    executedPage = clampNumber(executedPage, 1, executedTotalPages);
    renderExecutedTable();
    renderExecutedPaginationControls();
}

function attachExecutedPaginationListeners() {
    if (!executedPagination) resolveExecutedPaginationElements();
    if (!executedPagePrevBtn || !executedPageNextBtn || !executedPageInput) return;

    onExecutedPrevClick = () => {
        executedPage -= 1;
        refreshExecutedView();
    };
    onExecutedNextClick = () => {
        executedPage += 1;
        refreshExecutedView();
    };
    onExecutedPageChange = () => {
        const nextPage = Number.parseInt(executedPageInput.value, 10);
        if (Number.isNaN(nextPage)) {
            executedPageInput.value = String(executedPage);
            return;
        }
        executedPage = nextPage;
        refreshExecutedView();
    };
    onExecutedPageKeydown = (event) => {
        if (event.key !== "Enter") return;
        onExecutedPageChange();
        executedPageInput.blur();
    };

    executedPagePrevBtn.addEventListener("click", onExecutedPrevClick);
    executedPageNextBtn.addEventListener("click", onExecutedNextClick);
    executedPageInput.addEventListener("change", onExecutedPageChange);
    executedPageInput.addEventListener("keydown", onExecutedPageKeydown);
}

function detachExecutedPaginationListeners() {
    if (executedPagePrevBtn && onExecutedPrevClick) {
        executedPagePrevBtn.removeEventListener("click", onExecutedPrevClick);
    }
    if (executedPageNextBtn && onExecutedNextClick) {
        executedPageNextBtn.removeEventListener("click", onExecutedNextClick);
    }
    if (executedPageInput && onExecutedPageChange) {
        executedPageInput.removeEventListener("change", onExecutedPageChange);
    }
    if (executedPageInput && onExecutedPageKeydown) {
        executedPageInput.removeEventListener("keydown", onExecutedPageKeydown);
    }

    onExecutedPrevClick = null;
    onExecutedNextClick = null;
    onExecutedPageChange = null;
    onExecutedPageKeydown = null;
}

function queueDashboardRefresh() {
    if (!isActive) return;
    if (document.hidden) return;
    if (refreshInFlight) {
        refreshQueued = true;
        return;
    }

    refreshInFlight = true;
    loadDashboard()
        .catch((err) => console.error("Failed to load campaigns", err))
        .finally(() => {
            refreshInFlight = false;
            if (refreshQueued) {
                refreshQueued = false;
                queueDashboardRefresh();
            }
        });
}

async function loadDashboard() {
    try {
        if (!isActive) return;
        const res = await fetch(`${API_URL}/dashboard`, { cache: 'no-store' });
        if (!res.ok) throw new Error("Failed to fetch dashboard");
        const campaigns = await res.json();
        if (!isActive) return;

        // Fix: Include running statuses in scheduled list, exclude from executed
        const scheduled = campaigns.filter(c => c.status === 'scheduled' || runningStatuses.has(c.status) || pausedStatuses.has(c.status));
        const executed = campaigns.filter(c => c.status !== 'scheduled' && !runningStatuses.has(c.status) && !pausedStatuses.has(c.status));

        // Render Scheduled
        const scheduledTbody = document.querySelector("#scheduled-campaigns-table tbody");
        const executedTbodyLocal = document.querySelector("#executed-campaigns-table tbody");
        if (!scheduledTbody || !executedTbodyLocal) return;
        if (scheduled.length === 0) {
            scheduledTbody.innerHTML = `<tr><td colspan="6" class="text-center text-muted">Brak zaplanowanych wiadomości.</td></tr>`;
        } else {
            scheduledTbody.innerHTML = scheduled.map(c => {
                const isRunning = runningStatuses.has(c.status);
                const isPaused = pausedStatuses.has(c.status);
                const statusDot = isRunning ? '<span class="status-dot"></span>' : '';
                const statusBadgeClass = isRunning ? 'badge-success' : (isPaused ? 'badge-secondary' : 'badge-warning');
                const statusText = isRunning ? 'Wysyłanie...' : (isPaused ? 'Wstrzymane' : 'Zaplanowane');
                const countdownContent = isRunning ? 'Wysyłanie...' : (isPaused ? 'Wstrzymane' : (c.scheduled_for ? '...' : '-'));
                const rowClass = isRunning ? 'processing-row' : (isPaused ? 'paused-row' : '');

                // If processing, countdown logic might override 'Wysyłanie...' but that's fine.
                // Actually, for processing, we don't have a single scheduled_for possibly?
                // Or we do.

                return `
            <tr class="${rowClass}" onclick="window.appNavigate('campaign_details.html?id=${c.id}')" style="cursor: pointer; transition: background 0.2s;" onmouseover="this.style.background='var(--bg)'" onmouseout="this.style.background='transparent'">
                <td>
                    ${statusDot}
                    ${c.id}
                </td>
                <td>${escapeHTML(c.subject)}</td>
                <td>${c.scheduled_for ? new Date(c.scheduled_for).toLocaleString() : '-'}</td>
                <td class="countdown-cell" data-target="${(!isRunning && !isPaused) ? (c.scheduled_for || '') : ''}">${countdownContent}</td>
                <td>${c.total_jobs}</td>
                <td><span class="badge ${statusBadgeClass}">${statusText}</span></td>
            </tr>
            `}).join("");
            startCountdownTimer();
        }

        // Render Executed (paged)
        executedTbody = executedTbodyLocal;
        executedCampaigns = executed;
        refreshExecutedView();

    } catch (err) {
        console.error("Failed to load campaigns", err);
    }
}

function startCountdownTimer() {
    if (countdownInterval) clearInterval(countdownInterval);
    updateCountdowns(); // Run immediately
    countdownInterval = setInterval(updateCountdowns, 1000);
}

function updateCountdowns() {
    const cells = document.querySelectorAll('.countdown-cell');
    if (cells.length === 0) {
        if (countdownInterval) {
            clearInterval(countdownInterval);
            countdownInterval = null;
        }
        return;
    }

    const now = new Date();

    cells.forEach(cell => {
        const targetStr = cell.dataset.target;
        if (!targetStr) return;

        const target = new Date(targetStr);
        const diff = target - now;

        if (diff <= 0) {
            cell.innerText = "Wysyłanie...";
            return;
        }

        const days = Math.floor(diff / (1000 * 60 * 60 * 24));
        const hours = Math.floor((diff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
        const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
        const seconds = Math.floor((diff % (1000 * 60)) / 1000);

        let parts = [];
        if (days > 0) parts.push(`${days}d`);
        if (hours > 0) parts.push(`${hours}h`);
        if (minutes > 0) parts.push(`${minutes}m`);
        parts.push(`${seconds}s`);

        cell.innerText = parts.join(" ");
    });
}

export async function init() {
    isActive = true;
    executedPage = 1;
    resolveExecutedPaginationElements();
    if (executedPagination) executedPagination.classList.add("hidden");
    attachExecutedPaginationListeners();

    queueDashboardRefresh();

    if (dashboardRefreshInterval) clearInterval(dashboardRefreshInterval);
    dashboardRefreshInterval = setInterval(() => {
        if (document.hidden) return;
        queueDashboardRefresh();
    }, DASHBOARD_REFRESH_INTERVAL_MS);

    window.addEventListener(NOTIFICATIONS_REFRESH_EVENT, queueDashboardRefresh);
    document.addEventListener('visibilitychange', queueDashboardRefresh);
}

export function destroy() {
    isActive = false;

    detachExecutedPaginationListeners();
    executedCampaigns = [];
    executedPage = 1;
    executedTotalPages = 1;
    executedTbody = null;
    executedPagination = null;
    executedPagePrevBtn = null;
    executedPageNextBtn = null;
    executedPageInput = null;
    executedPageTotal = null;

    window.removeEventListener(NOTIFICATIONS_REFRESH_EVENT, queueDashboardRefresh);
    document.removeEventListener('visibilitychange', queueDashboardRefresh);
    if (dashboardRefreshInterval) {
        clearInterval(dashboardRefreshInterval);
        dashboardRefreshInterval = null;
    }
    refreshInFlight = false;
    refreshQueued = false;
    if (countdownInterval) {
        clearInterval(countdownInterval);
        countdownInterval = null;
    }
}
