import { API_URL, escapeHTML } from './utils.js';

const runningStatuses = new Set(['processing', 'sending']);

async function loadDashboard() {
    try {
        const res = await fetch(`${API_URL}/dashboard`);
        const campaigns = await res.json();

        // Fix: Include running statuses in scheduled list, exclude from executed
        const scheduled = campaigns.filter(c => c.status === 'scheduled' || runningStatuses.has(c.status));
        const executed = campaigns.filter(c => c.status !== 'scheduled' && !runningStatuses.has(c.status));

        // Render Scheduled
        const scheduledTbody = document.querySelector("#scheduled-campaigns-table tbody");
        if (scheduled.length === 0) {
            scheduledTbody.innerHTML = `<tr><td colspan="6" class="text-center text-muted">Brak zaplanowanych wiadomości.</td></tr>`;
        } else {
            scheduledTbody.innerHTML = scheduled.map(c => {
                const isProcessing = runningStatuses.has(c.status);
                const statusDot = isProcessing ? '<span class="status-dot"></span>' : '';
                const statusBadgeClass = isProcessing ? 'badge-success' : 'badge-warning'; // or badge-info
                const statusText = isProcessing ? 'Wysyłanie...' : 'Zaplanowane';
                const countdownContent = isProcessing ? 'Wysyłanie...' : (c.scheduled_for ? '...' : '-');
                const rowClass = isProcessing ? 'processing-row' : '';

                // If processing, countdown logic might override 'Wysyłanie...' but that's fine.
                // Actually, for processing, we don't have a single scheduled_for possibly?
                // Or we do.

                return `
            <tr class="${rowClass}" onclick="window.location.href='campaign_details.html?id=${c.id}'" style="cursor: pointer; transition: background 0.2s;" onmouseover="this.style.background='var(--bg)'" onmouseout="this.style.background='transparent'">
                <td>
                    ${statusDot}
                    ${c.id}
                </td>
                <td>${escapeHTML(c.subject)}</td>
                <td>${c.scheduled_for ? new Date(c.scheduled_for).toLocaleString() : '-'}</td>
                <td class="countdown-cell" data-target="${!isProcessing ? (c.scheduled_for || '') : ''}">${countdownContent}</td>
                <td>${c.total_jobs}</td>
                <td><span class="badge ${statusBadgeClass}">${statusText}</span></td>
            </tr>
            `}).join("");
            startCountdownTimer();
        }

        // Render Executed
        const executedTbody = document.querySelector("#executed-campaigns-table tbody");
        executedTbody.innerHTML = executed.map(c => `
      <tr onclick="window.location.href='campaign_details.html?id=${c.id}'" style="cursor: pointer; transition: background 0.2s;" onmouseover="this.style.background='var(--bg)'" onmouseout="this.style.background='transparent'">
        <td>${c.id}</td>
        <td>${escapeHTML(c.subject)}</td>
        <td>${new Date(c.created_at).toLocaleString()}</td>
        <td><span class="badge badge-success">${c.sent_jobs}</span></td>
        <td><span class="badge badge-failed">${c.failed_jobs}</span></td>
        <td>${c.total_jobs}</td>
      </tr>
    `).join("");

    } catch (err) {
        console.error("Failed to load campaigns", err);
    }
}

document.addEventListener("DOMContentLoaded", () => {
    loadDashboard();
});

let countdownInterval = null;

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
        if (!targetStr) {
            cell.innerText = "-";
            return;
        }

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

// Live Execution Notification Logic
let executionNotificationInterval = null;
let activeExecutionCampaignId = null;
let executionCountdownInterval = null;
let executionCountdownEndsAt = null;

async function checkRunningTasks() {
    try {
        const res = await fetch(`${API_URL}/dashboard`);
        if (!res.ok) return;
        const campaigns = await res.json();

        // Check for running status
        const running = campaigns.find(c => runningStatuses.has(c.status));

        if (running) {
            showExecutionNotification(running);
        } else {
            hideExecutionNotification();
        }

    } catch (e) {
        console.error("Check running tasks failed", e);
    }
}

function showExecutionNotification(campaign) {
    let notif = document.getElementById("live-execution-notification");
    const isNewCampaign = activeExecutionCampaignId !== campaign.id;

    if (!notif) {
        notif = document.createElement("div");
        notif.id = "live-execution-notification";
        notif.className = "live-execution-notification";

        notif.innerHTML = `
            <div class="live-spinner"></div>
            <div class="live-execution-content">
                <div class="live-execution-title">Wysyłanie w toku...</div>
                <div class="live-execution-subtitle" id="live-notif-subtitle"></div>
            </div>
        `;
        document.body.appendChild(notif);
    }
    notif.onclick = () => window.location.href = `campaign_details.html?id=${campaign.id}`;

    const subtitle = document.getElementById("live-notif-subtitle");
    if (subtitle) {
        subtitle.innerText = `Kampania #${campaign.id}: ${escapeHTML(campaign.subject)}`;
    }

    if (isNewCampaign) {
        activeExecutionCampaignId = campaign.id;
        startExecutionCountdown();
    }
}

function hideExecutionNotification() {
    const notif = document.getElementById("live-execution-notification");
    if (notif) {
        notif.remove();
    }
    activeExecutionCampaignId = null;
    executionCountdownEndsAt = null;
    if (executionCountdownInterval) {
        clearInterval(executionCountdownInterval);
        executionCountdownInterval = null;
    }
}

function startExecutionCountdown() {
    const title = document.querySelector("#live-execution-notification .live-execution-title");
    if (!title) return;

    executionCountdownEndsAt = Date.now() + 3000;

    if (executionCountdownInterval) {
        clearInterval(executionCountdownInterval);
    }

    const updateTitle = () => {
        const remainingMs = executionCountdownEndsAt - Date.now();
        if (remainingMs > 0) {
            const seconds = Math.ceil(remainingMs / 1000);
            title.innerText = `Za ${seconds} s rozpocznie się zadanie`;
        } else {
            title.innerText = "Wysyłanie w toku...";
            if (executionCountdownInterval) {
                clearInterval(executionCountdownInterval);
                executionCountdownInterval = null;
            }
        }
    };

    updateTitle();
    executionCountdownInterval = setInterval(updateTitle, 200);
}

// Start polling
setInterval(checkRunningTasks, 2000);
checkRunningTasks();
