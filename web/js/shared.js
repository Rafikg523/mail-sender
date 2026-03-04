import { API_URL } from './utils.js';

export async function fetchConfig() {
    try {
        const res = await fetch(`${API_URL}/config`);
        if (!res.ok) {
            throw new Error(`Failed to fetch config (${res.status})`);
        }
        const data = await res.json();
        return data;
    } catch (err) {
        console.error("Failed to fetch config", err);
    }
    return {};
}

export async function updateScheduledBadge() {
    try {
        const res = await fetch(`${API_URL}/scheduler/jobs`);
        if (!res.ok) {
            throw new Error(`Failed to fetch scheduler jobs (${res.status})`);
        }
        const jobs = await res.json();
        if (!Array.isArray(jobs)) {
            throw new Error("Invalid scheduler jobs payload");
        }
        const pendingCount = jobs.filter(j => j.status === 'scheduled').length;
        const badge = document.getElementById("scheduled-count-badge");
        if (badge) {
            badge.innerText = pendingCount;
            if (pendingCount > 0) {
                badge.classList.remove("hidden");
                badge.style.display = "inline-flex";
            } else {
                badge.classList.add("hidden");
                badge.style.display = "none";
            }
        }
    } catch (err) {
        console.error("Failed to update badge", err);
    }
}

export function updateSavedTime(campaigns) {
    if (!campaigns) {
        // Fetch if not provided
        // For simplicity, we might skip this unless on dashboard
        const cached = localStorage.getItem('savedSeconds');
        if (cached) {
            renderSavedTime(parseInt(cached));
        }
        return;
    }

    let totalSavedSeconds = 0;
    campaigns.forEach(c => {
        if (c.total_jobs > 0) {
            // Assume 30s saved per email vs manual
            totalSavedSeconds += c.total_jobs * 30;
        }
    });
    localStorage.setItem('savedSeconds', totalSavedSeconds);
    renderSavedTime(totalSavedSeconds);
}

function renderSavedTime(seconds) {
    const el = document.getElementById('saved-time-value');
    if (!el) return;

    if (seconds < 60) {
        el.innerText = `${seconds} s`;
    } else if (seconds < 3600) {
        el.innerText = `${Math.floor(seconds / 60)} min`;
    } else {
        el.innerText = `${(seconds / 3600).toFixed(1)} h`;
    }
}
