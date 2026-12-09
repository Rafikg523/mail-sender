import { API_URL, escapeHTML } from '../js/utils.js';

const RUNNING_STATUSES = new Set(['running', 'processing', 'sending']);
const NOTIFICATION_ANIM_MS = 260;
const NOTIFICATIONS_REFRESH_EVENT = "notifications:refresh";
const NOTIFICATIONS_REFRESH_INTERVAL_MS = 5000;
const SENT_MESSAGES_CACHE_KEY = "sentMessagesTotal";

export class AppSidebar extends HTMLElement {
    constructor() {
        super();
        this.notificationsRefreshInterval = null;
        this.notificationsCountdownInterval = null;
        this.refreshInFlight = false;
        this.refreshQueued = false;
        this.refreshQueueTimer = null;
        this.dueRefreshTriggered = new Set();
        this.handleNotificationsRefreshEvent = this.handleNotificationsRefreshEvent.bind(this);
        this.handleVisibilityChange = this.handleVisibilityChange.bind(this);
    }

    connectedCallback() {
        this.style.display = 'contents';
        const activePage = this.getAttribute('active') || 'dashboard';

        this.innerHTML = `
            <aside class="sidebar">
                <a class="logo" href="new_campaign.html" aria-label="Przejdź do nowej wiadomości">
                    <img src="logo.png" alt="Logo" style="height: 48px; width: auto;">
                    Mail Sender
                </a>

                <nav>
                    <a href="new_campaign.html" data-nav="newCampaign" class="nav-item ${activePage === 'newCampaign' ? 'active' : ''}">
                        + Nowa wiadomość
                    </a>
                    <a href="index.html" data-nav="dashboard" class="nav-item ${activePage === 'dashboard' ? 'active' : ''}">
                        Centrum wiadomości
                    </a>
                    <a href="verified_emails.html" data-nav="verifiedEmails" class="nav-item ${activePage === 'verifiedEmails' ? 'active' : ''}">
                        Maile zweryfikowane
                    </a>
                    <a href="login.html" id="logout-link" class="nav-item">Wyloguj</a>
                </nav>

                <div class="sidebar-section">
                    <div class="sidebar-section-title">Powiadomienia</div>
                    <ul id="sidebar-notifications" class="notification-list" aria-live="polite">
                        <li class="notification-item muted">
                            <div class="notification-link">
                                <span class="notification-dot"></span>
                                <span class="notification-text">Ładowanie powiadomień...</span>
                            </div>
                        </li>
                    </ul>
                </div>

                <div id="sent-messages-container"
                    style="margin-top: auto; color: var(--success); font-weight: 600; font-size: 0.9rem;">
                    Wysłano <span id="sent-messages-value">0</span> wiadomości
                </div>
            </aside>
        `;

        const logoutLink = this.querySelector('#logout-link');
        if (logoutLink) {
            logoutLink.addEventListener('click', async (event) => {
                event.preventDefault();
                try {
                    await fetch(`${API_URL}/logout`, { method: 'POST' });
                } catch (err) {
                    console.error('Logout failed', err);
                }
                window.location.href = 'login.html';
            });
        }

        this.renderSentMessagesFromCache();
        this.startNotificationUpdates();
        window.addEventListener(NOTIFICATIONS_REFRESH_EVENT, this.handleNotificationsRefreshEvent);
        document.addEventListener('visibilitychange', this.handleVisibilityChange);
    }

    disconnectedCallback() {
        window.removeEventListener(NOTIFICATIONS_REFRESH_EVENT, this.handleNotificationsRefreshEvent);
        document.removeEventListener('visibilitychange', this.handleVisibilityChange);
        if (this.notificationsRefreshInterval) {
            clearInterval(this.notificationsRefreshInterval);
            this.notificationsRefreshInterval = null;
        }
        if (this.notificationsCountdownInterval) {
            clearInterval(this.notificationsCountdownInterval);
            this.notificationsCountdownInterval = null;
        }
        if (this.refreshQueueTimer) {
            clearTimeout(this.refreshQueueTimer);
            this.refreshQueueTimer = null;
        }
        this.dueRefreshTriggered.clear();
    }

    startNotificationUpdates() {
        this.queueNotificationsRefresh();

        if (this.notificationsRefreshInterval) {
            clearInterval(this.notificationsRefreshInterval);
        }
        this.notificationsRefreshInterval = setInterval(() => {
            this.queueNotificationsRefresh();
        }, NOTIFICATIONS_REFRESH_INTERVAL_MS);

        if (this.notificationsCountdownInterval) {
            clearInterval(this.notificationsCountdownInterval);
        }
        this.notificationsCountdownInterval = setInterval(() => {
            this.updateNotificationCountdowns();
        }, 1000);
    }

    handleNotificationsRefreshEvent(event) {
        const delayMs = Number(event?.detail?.delayMs || 0);
        this.queueNotificationsRefresh({ delayMs });
    }

    handleVisibilityChange() {
        if (document.visibilityState === 'visible') {
            this.queueNotificationsRefresh();
        }
    }

    queueNotificationsRefresh({ delayMs = 0 } = {}) {
        if (!this.isConnected) return;

        if (this.refreshQueueTimer) {
            clearTimeout(this.refreshQueueTimer);
            this.refreshQueueTimer = null;
        }

        if (delayMs > 0) {
            this.refreshQueueTimer = window.setTimeout(() => {
                this.refreshQueueTimer = null;
                this.queueNotificationsRefresh();
            }, delayMs);
            return;
        }

        if (this.refreshInFlight) {
            this.refreshQueued = true;
            return;
        }

        this.refreshInFlight = true;
        this.refreshSidebarData()
            .catch((err) => console.error("Failed to refresh sidebar data", err))
            .finally(() => {
                this.refreshInFlight = false;
                if (this.refreshQueued) {
                    this.refreshQueued = false;
                    this.queueNotificationsRefresh();
                }
            });
    }

    async refreshSidebarData() {
        await this.refreshNotifications();
    }

    async refreshNotifications() {
        const list = this.querySelector("#sidebar-notifications");
        if (!list) return;

        let campaigns = [];
        try {
            const res = await fetch(`${API_URL}/dashboard`, { cache: "no-store" });
            if (!res.ok) {
                throw new Error("Failed to fetch dashboard");
            }
            campaigns = await res.json();
        } catch (err) {
            console.error("Failed to load sidebar notifications", err);
            list.innerHTML = `
                <li class="notification-item muted">
                    <div class="notification-link">
                        <span class="notification-dot"></span>
                        <span class="notification-text">Nie udało się wczytać powiadomień.</span>
                    </div>
                </li>
            `;
            return;
        }

        this.updateSentMessages(campaigns);

        const parseDate = (value) => {
            if (!value) return null;
            const d = new Date(value);
            return Number.isNaN(d.getTime()) ? null : d;
        };

        const getCampaignTime = (campaign) => {
            return parseDate(campaign?.scheduled_for) || parseDate(campaign?.created_at);
        };

        const now = new Date();
        const byClosestTime = (a, b) => {
            const ta = getCampaignTime(a);
            const tb = getCampaignTime(b);

            const da = ta ? Math.abs(ta - now) : Number.POSITIVE_INFINITY;
            const db = tb ? Math.abs(tb - now) : Number.POSITIVE_INFINITY;

            if (da !== db) return da - db;
            return (b?.id || 0) - (a?.id || 0);
        };

        const notifications = [];

        const failedCampaigns = campaigns
            .filter(c => c.failed_jobs > 0)
            .sort(byClosestTime);
        const failedIds = new Set(failedCampaigns.map(c => c.id));
        failedCampaigns.forEach(campaign => {
            notifications.push({
                key: `campaign-${campaign.id}`,
                type: "danger",
                link: `campaign_details.html?id=${campaign.id}`,
                title: escapeHTML(campaign.subject),
            });
        });

        const runningCampaigns = campaigns
            .filter(c => !failedIds.has(c.id) && RUNNING_STATUSES.has((c.status || "").toLowerCase()))
            .sort(byClosestTime);
        runningCampaigns.forEach(campaign => {
            notifications.push({
                key: `campaign-${campaign.id}`,
                type: "success",
                pulse: true,
                link: `campaign_details.html?id=${campaign.id}`,
                title: escapeHTML(campaign.subject),
            });
        });

        const scheduledCampaigns = campaigns
            .filter(c => !failedIds.has(c.id) && c.status === "scheduled" && c.scheduled_for)
            .sort(byClosestTime);
        scheduledCampaigns.forEach(campaign => {
            notifications.push({
                key: `campaign-${campaign.id}`,
                type: "warning",
                link: `scheduled_details.html?id=${campaign.id}`,
                title: escapeHTML(campaign.subject),
                countdownTarget: campaign.scheduled_for,
                layout: "scheduled"
            });
        });

        const doneCampaigns = campaigns
            .filter(c => !failedIds.has(c.id) && c.status === "done")
            .sort(byClosestTime);
        doneCampaigns.forEach(campaign => {
            notifications.push({
                key: `campaign-${campaign.id}`,
                type: "success",
                link: `campaign_details.html?id=${campaign.id}`,
                title: escapeHTML(campaign.subject),
                itemClass: "completed",
            });
        });

        if (notifications.length === 0) {
            notifications.push({
                key: "empty-notifications",
                type: "",
                title: "Brak aktualnych powiadomień.",
                itemClass: "muted",
            });
        }

        this.renderNotifications(list, notifications);

        this.updateNotificationCountdowns();
    }

    renderSentMessagesFromCache() {
        let cached = null;
        try {
            cached = localStorage.getItem(SENT_MESSAGES_CACHE_KEY);
        } catch {
            cached = null;
        }

        if (!cached) return;
        const parsed = Number.parseInt(cached, 10);
        if (!Number.isFinite(parsed)) return;
        this.renderSentMessages(parsed);
    }

    updateSentMessages(campaigns) {
        if (!Array.isArray(campaigns)) return;

        const totalSent = campaigns.reduce((sum, campaign) => {
            const sent = Number(campaign?.sent_jobs || 0);
            if (!Number.isFinite(sent) || sent <= 0) return sum;
            return sum + sent;
        }, 0);

        try {
            localStorage.setItem(SENT_MESSAGES_CACHE_KEY, String(totalSent));
        } catch {
            // Ignore cache write failures (e.g., blocked storage).
        }

        this.renderSentMessages(totalSent);
    }

    renderSentMessages(count) {
        const el = this.querySelector("#sent-messages-value");
        if (!el) return;
        const safeCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
        el.innerText = safeCount.toLocaleString("pl-PL");
    }

    renderNotifications(list, notifications) {
        const prefersReducedMotion = typeof window !== "undefined"
            && window.matchMedia
            && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

        // Remove non-keyed placeholders like "Ładowanie..." or error message.
        Array.from(list.children).forEach(child => {
            if (!(child instanceof HTMLElement)) return;
            if (!child.dataset || !child.dataset.key) child.remove();
        });

        const existing = new Map();
        const firstRects = new Map();

        const existingEls = Array.from(list.querySelectorAll('li.notification-item[data-key]'));
        existingEls.forEach(el => {
            if (!(el instanceof HTMLElement)) return;
            if (el.classList.contains("is-leaving")) return;
            const key = el.dataset.key;
            if (!key) return;
            existing.set(key, el);
            if (!prefersReducedMotion) {
                firstRects.set(key, el.getBoundingClientRect());
            }
        });

        const nextKeys = new Set(notifications.map(n => n.key).filter(Boolean));

        const leaving = [];
        for (const [key, el] of existing.entries()) {
            if (!nextKeys.has(key)) leaving.push(el);
        }

        if (prefersReducedMotion) {
            leaving.forEach(el => el.remove());
        } else {
            const containerRect = list.getBoundingClientRect();
            leaving.forEach(el => {
                const key = el.dataset.key;
                const rect = key ? firstRects.get(key) : null;
                if (!rect) {
                    el.remove();
                    return;
                }
                el.classList.add("is-leaving");
                el.style.position = "absolute";
                el.style.top = `${rect.top - containerRect.top}px`;
                el.style.left = `${rect.left - containerRect.left}px`;
                el.style.width = `${rect.width}px`;
            });
        }

        const nextElements = [];
        const entering = [];

        notifications.forEach(item => {
            if (!item?.key) return;
            let el = existing.get(item.key);
            const isNew = !el;
            if (!el) {
                el = document.createElement("li");
                el.dataset.key = item.key;
                entering.push(el);
            }

            this.updateNotificationElement(el, item);
            if (!prefersReducedMotion && isNew) {
                el.classList.add("anim-enter");
            }
            list.appendChild(el);
            nextElements.push({ key: item.key, el, isNew });
        });

        if (prefersReducedMotion) return;

        // Put leaving items on top (DOM order) while they fade out.
        leaving.forEach(el => list.appendChild(el));

        const moved = [];
        nextElements.forEach(({ key, el, isNew }) => {
            if (isNew) return;
            const first = firstRects.get(key);
            if (!first) return;
            const last = el.getBoundingClientRect();
            const dx = first.left - last.left;
            const dy = first.top - last.top;
            if (dx === 0 && dy === 0) return;
            el.style.transition = "none";
            el.style.transform = `translate(${dx}px, ${dy}px)`;
            el.getBoundingClientRect();
            moved.push(el);
        });

        requestAnimationFrame(() => {
            moved.forEach(el => {
                el.style.transition = "";
                el.style.transform = "";
            });

            entering.forEach(el => el.classList.remove("anim-enter"));
            leaving.forEach(el => el.classList.add("anim-leave"));
        });

        window.setTimeout(() => {
            leaving.forEach(el => el.remove());
        }, NOTIFICATION_ANIM_MS + 60);
    }

    updateNotificationElement(el, item) {
        el.className = "notification-item";
        if (item.itemClass) {
            el.classList.add(item.itemClass);
        }
        el.classList.remove("is-leaving", "anim-leave");
        el.style.position = "";
        el.style.top = "";
        el.style.left = "";
        el.style.width = "";

        const dotClasses = [
            "notification-dot",
            item.type,
            item.pulse ? "pulse" : ""
        ].filter(Boolean).join(" ");

        const title = item.title || "";
        const countdownTarget = item.countdownTarget ? escapeHTML(item.countdownTarget) : "";

        let body = '';
        if (item.layout === "scheduled") {
            body = `
                <div class="notification-body">
                    <span class="notification-title">${title}</span>
                    <span class="notification-subtext">
                        <span class="notification-time" data-countdown-target="${countdownTarget}">...</span>
                    </span>
                </div>
            `;
        } else {
            body = `
                <div class="notification-body">
                    <span class="notification-title">${title}</span>
                </div>
            `;
        }

        const content = `
            <span class="${dotClasses}"></span>
            ${body}
        `;

        if (item.link) {
            el.innerHTML = `
                <a class="notification-link" href="${item.link}">
                    ${content}
                </a>
            `;
            return;
        }

        el.innerHTML = `
            <div class="notification-link">
                ${content}
            </div>
        `;
    }

    updateNotificationCountdowns() {
        const targets = this.querySelectorAll(".notification-time[data-countdown-target]");
        if (targets.length === 0) {
            this.dueRefreshTriggered.clear();
            return;
        }

        const now = new Date();
        const seenKeys = new Set();

        targets.forEach(el => {
            const item = el.closest(".notification-item");
            const dot = item ? item.querySelector(".notification-dot") : null;
            const key = item?.dataset?.key || null;
            if (key) seenKeys.add(key);

            const targetStr = el.dataset.countdownTarget;
            if (!targetStr) {
                el.innerText = "-";
                el.classList.remove("due");
                if (dot) {
                    dot.classList.remove("success", "pulse");
                    dot.classList.add("warning");
                }
                if (key) this.dueRefreshTriggered.delete(key);
                return;
            }

            const target = new Date(targetStr);
            const diff = target - now;

            if (isNaN(diff)) {
                el.innerText = "-";
                el.classList.remove("due");
                if (dot) {
                    dot.classList.remove("success", "pulse");
                    dot.classList.add("warning");
                }
                if (key) this.dueRefreshTriggered.delete(key);
                return;
            }

            if (diff <= 0) {
                el.innerText = "teraz";
                el.classList.add("due");
                if (dot) {
                    dot.classList.remove("warning");
                    dot.classList.add("success", "pulse");
                }
                if (key) {
                    if (!this.dueRefreshTriggered.has(key)) {
                        this.dueRefreshTriggered.add(key);
                        this.queueNotificationsRefresh();
                        // Small retry to avoid racing the scheduler/DB update.
                        this.queueNotificationsRefresh({ delayMs: 1200 });
                    }
                }
                return;
            }

            el.classList.remove("due");
            if (dot) {
                dot.classList.remove("success", "pulse");
                dot.classList.add("warning");
            }
            if (key && this.dueRefreshTriggered.has(key)) {
                this.dueRefreshTriggered.delete(key);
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

            el.innerText = parts.join(" ");
        });

        // Cleanup keys for notifications that no longer have countdowns (e.g. started / removed).
        this.dueRefreshTriggered.forEach(key => {
            if (!seenKeys.has(key)) this.dueRefreshTriggered.delete(key);
        });
    }
}

customElements.define('app-sidebar', AppSidebar);
