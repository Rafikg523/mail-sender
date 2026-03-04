import { API_URL, escapeHTML, showConfirmation, showToast } from './utils.js';

let isActive = false;
let refreshInFlight = false;
let refreshQueued = false;
let tbody = null;
let countEl = null;
let refreshBtn = null;
let onRefreshClick = null;
let onTableClick = null;
let onVerifiedEmailsChanged = null;

function resolveElements() {
    tbody = document.querySelector('#verified-emails-table tbody');
    countEl = document.getElementById('verified-emails-count');
    refreshBtn = document.getElementById('btn-refresh-verified-emails');
}

function normalizeVerifiedEmailItem(item) {
    const emailValue = typeof item === 'string' ? item : item?.email;
    const email = String(emailValue || '').trim().toLowerCase();
    if (!email) return null;

    const createdAt = typeof item === 'string' ? null : item?.created_at;
    return {
        email,
        createdAt,
    };
}

function formatCreatedAt(value) {
    if (!value) return '-';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '-';
    return date.toLocaleString('pl-PL');
}

function renderEmpty(message) {
    if (!tbody) return;
    if (countEl) {
        countEl.innerText = '0';
    }
    tbody.innerHTML = `<tr><td colspan="4" class="verified-emails-placeholder">${escapeHTML(message)}</td></tr>`;
}

function renderVerifiedEmails(items) {
    if (!tbody || !countEl) return;

    countEl.innerText = String(items.length);

    if (items.length === 0) {
        renderEmpty('Brak zweryfikowanych maili.');
        return;
    }

    tbody.innerHTML = items
        .map((item, index) => {
            const safeEmail = escapeHTML(item.email);
            const safeCreatedAt = escapeHTML(formatCreatedAt(item.createdAt));
            const encodedEmail = encodeURIComponent(item.email);

            return `
                <tr>
                    <td>${index + 1}</td>
                    <td class="verified-email-col" title="${safeEmail}">${safeEmail}</td>
                    <td>${safeCreatedAt}</td>
                    <td class="verified-email-actions-cell">
                        <button
                            type="button"
                            class="btn btn-outline btn-verified-email-delete"
                            data-action="delete-verified-email"
                            data-email="${encodedEmail}">
                            Usuń
                        </button>
                    </td>
                </tr>
            `;
        })
        .join('');
}

async function loadVerifiedEmails({ silentError = false } = {}) {
    if (!isActive) return;
    if (refreshInFlight) {
        refreshQueued = true;
        return;
    }

    refreshInFlight = true;
    if (refreshBtn) {
        refreshBtn.disabled = true;
    }

    try {
        const res = await fetch(`${API_URL}/verified-emails`, { cache: 'no-store' });
        if (!res.ok) {
            throw new Error('Nie udało się pobrać listy maili');
        }

        const payload = await res.json();
        if (!isActive) return;

        const normalized = Array.isArray(payload)
            ? payload
                .map(normalizeVerifiedEmailItem)
                .filter(Boolean)
            : [];

        const deduped = [];
        const seen = new Set();
        normalized.forEach((item) => {
            if (seen.has(item.email)) return;
            seen.add(item.email);
            deduped.push(item);
        });

        renderVerifiedEmails(deduped);
    } catch (err) {
        console.error('Failed to load verified emails', err);
        if (!isActive) return;

        renderEmpty('Nie udało się wczytać listy maili.');
        if (!silentError) {
            showToast(`Błąd: ${err.message}`, 'error');
        }
    } finally {
        refreshInFlight = false;
        if (refreshBtn) {
            refreshBtn.disabled = false;
        }

        if (refreshQueued) {
            refreshQueued = false;
            loadVerifiedEmails({ silentError: true });
        }
    }
}

async function deleteVerifiedEmail(email) {
    try {
        const res = await fetch(`${API_URL}/verified-emails?email=${encodeURIComponent(email)}`, {
            method: 'DELETE',
        });
        const payload = await res.json().catch(() => ({}));

        if (!res.ok) {
            throw new Error(payload.detail || 'Nie udało się usunąć maila');
        }

        if (payload.deleted) {
            showToast('Mail usunięty z listy zweryfikowanych.', 'success');
        } else {
            showToast('Mail nie był na liście zweryfikowanych.', 'warning');
        }

        window.dispatchEvent(new CustomEvent('verified-emails:changed'));
        await loadVerifiedEmails({ silentError: true });
    } catch (err) {
        console.error('Failed to delete verified email', err);
        showToast(`Błąd: ${err.message}`, 'error');
    }
}

function handleTableClick(event) {
    const button = event.target instanceof HTMLElement
        ? event.target.closest('button[data-action="delete-verified-email"]')
        : null;
    if (!button) return;

    const encodedEmail = button.dataset.email || '';
    const email = decodeURIComponent(encodedEmail);
    if (!email) return;

    showConfirmation(
        'Usuń mail',
        `Czy usunąć <strong>${escapeHTML(email)}</strong> z listy zweryfikowanych?`,
        async () => {
            await deleteVerifiedEmail(email);
        },
        { allowHtml: true }
    );
}

export async function init() {
    isActive = true;
    refreshInFlight = false;
    refreshQueued = false;

    resolveElements();
    if (!tbody || !countEl) {
        return;
    }

    onRefreshClick = () => {
        loadVerifiedEmails();
    };

    onTableClick = (event) => {
        handleTableClick(event);
    };

    onVerifiedEmailsChanged = () => {
        loadVerifiedEmails({ silentError: true });
    };

    refreshBtn?.addEventListener('click', onRefreshClick);
    tbody.addEventListener('click', onTableClick);
    window.addEventListener('verified-emails:changed', onVerifiedEmailsChanged);

    renderEmpty('Ładowanie listy...');
    await loadVerifiedEmails({ silentError: true });
}

export function destroy() {
    isActive = false;

    if (refreshBtn && onRefreshClick) {
        refreshBtn.removeEventListener('click', onRefreshClick);
    }
    if (tbody && onTableClick) {
        tbody.removeEventListener('click', onTableClick);
    }
    if (onVerifiedEmailsChanged) {
        window.removeEventListener('verified-emails:changed', onVerifiedEmailsChanged);
    }

    onRefreshClick = null;
    onTableClick = null;
    onVerifiedEmailsChanged = null;
    tbody = null;
    countEl = null;
    refreshBtn = null;
}
