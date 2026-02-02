import { API_URL, escapeHTML } from './utils.js';
import { updateScheduledBadge } from './shared.js';

let updateInterval = null;

async function loadScheduled() {
    try {
        const res = await fetch(`${API_URL}/scheduled`);
        const scheduledJobs = await res.json();

        const tbody = document.querySelector("#scheduled-table tbody");
        if (scheduledJobs.length === 0) {
            tbody.innerHTML = `<tr><td colspan="5" class="text-center text-muted">Brak zaplanowanych wiadomości.</td></tr>`;
            return;
        }

        tbody.innerHTML = scheduledJobs.map(j => {
            const nextRun = new Date(j.scheduled_for);
            return `
            <tr onclick="window.location.href='scheduled_details.html?id=${j.id}'" style="cursor: pointer; transition: background 0.2s;" onmouseover="this.style.background='var(--bg)'" onmouseout="this.style.background='transparent'">
                <td>${j.id}</td>
                <td>${escapeHTML(j.subject)}</td>
                <td>${nextRun.toLocaleString()}</td>
                <td class="countdown-cell" data-target="${j.scheduled_for || ''}">...</td>
                <td>${j.total_jobs}</td>
                <td><span class="badge badge-warning">Zaplanowane</span></td>
            </tr>
            `;
        }).join("");

        updateScheduledBadge();
        startCountdownTimer();

    } catch (err) {
        console.error("Failed to load scheduled jobs", err);
    }
}

let countdownInterval = null;

function startCountdownTimer() {
    if (countdownInterval) clearInterval(countdownInterval);
    updateCountdowns(); // Run immediately
    countdownInterval = setInterval(updateCountdowns, 1000);
}

function updateCountdowns() {
    const cells = document.querySelectorAll('.countdown-cell');

    // Clear interval only if this page is no longer active (or empty), 
    // but scheduled page refreshes data every 30s, so we keep it running.
    // If cells are gone (e.g. navigated away), we might clear it.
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

document.addEventListener("DOMContentLoaded", () => {
    loadScheduled();
    // Auto refresh every 30s
    updateInterval = setInterval(loadScheduled, 30000);
});
