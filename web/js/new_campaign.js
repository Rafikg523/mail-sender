import { API_URL, escapeHTML, showToast, showConfirmation } from './utils.js';
import { updateScheduledBadge, fetchConfig, setupCollapsibleSchedulePanel } from './shared.js';

let richEditor;
let selectedFiles = [];
let uploadQueue = [];
let activeUploads = 0;
const MAX_PARALLEL_UPLOADS = 3;
const EDITOR_ELEMENT_ID = 'editor';
const TINYMCE_JS = 'https://cdn.jsdelivr.net/npm/tinymce@7/tinymce.min.js';
let tinymceLoadPromise = null;
const PERSONALIZATION_FIELDS = Object.freeze({
    surname: { token: '[nazwisko]' },
    first_name: { token: '[imie]' }
});
const PERSONALIZATION_TOKENS = Object.values(PERSONALIZATION_FIELDS).map(field => field.token);
const SIGNATURE_TEMPLATE_URL = './signatures/example_company.html';
const SIGNATURE_TEMPLATE_MARKER = 'data-mail-sender-signature="example-company"';
let currentPresets = [];
let modal, presetList, saveModal;
let isActive = false;
let cleanupTasks = [];
let emailVerificationStatuses = new Map();
let emailVerificationFetchTimeout = null;
let emailVerificationRequestSeq = 0;
let ccEmailChips = [];
const EMAIL_VERIFICATION_TYPING_DEBOUNCE_MS = 700;
const NEW_CAMPAIGN_DRAFT_KEY = 'newCampaignDraft:v1';
const DRAFT_PERSIST_DEBOUNCE_MS = 250;
const WARNING_ICON_SVG = `
    <svg viewBox="0 0 20 20" aria-hidden="true">
        <path d="M10 2.5 18 17.5H2L10 2.5z" fill="#ef4444"></path>
        <path d="M10 7v5" stroke="#ffffff" stroke-width="2" stroke-linecap="round"></path>
        <circle cx="10" cy="14.5" r="1.1" fill="#ffffff"></circle>
    </svg>
`;
const CHECK_ICON_SVG = `
    <svg viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="8" fill="#22c55e"></circle>
        <path d="M6 10.2l2.4 2.4L14 7" stroke="#ffffff" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"></path>
    </svg>
`;
let draftPersistTimeout = null;
let draftPersistenceReady = false;
let isApplyingDraftState = false;

// Inline Schedule State
let scheduledDate = new Date();

function resetScheduleDate() {
    scheduledDate = new Date();
    scheduledDate.setSeconds(0);
    scheduledDate.setMilliseconds(0);
    // Default to tomorrow 12:00
    scheduledDate.setDate(scheduledDate.getDate() + 1);
    scheduledDate.setHours(12, 0, 0, 0);
}

function addCleanup(task) {
    cleanupTasks.push(task);
}

function addGlobalListener(target, event, handler, options) {
    if (!target || !target.addEventListener) return;
    target.addEventListener(event, handler, options);
    addCleanup(() => target.removeEventListener(event, handler, options));
}

function navigateTo(url) {
    if (window.appNavigate) {
        window.appNavigate(url);
        return;
    }
    window.location.href = url;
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

export async function init() {
    isActive = true;
    selectedFiles = [];
    uploadQueue = [];
    activeUploads = 0;
    currentPresets = [];
    richEditor = null;
    modal = null;
    presetList = null;
    saveModal = null;
    cachedDelays = [];
    delayFetchTimeout = null;
    delayValidationState = {
        isValid: true,
        mode: null
    };
    emailVerificationStatuses = new Map();
    emailVerificationFetchTimeout = null;
    emailVerificationRequestSeq = 0;
    ccEmailChips = [];
    draftPersistenceReady = false;
    isApplyingDraftState = false;
    if (draftPersistTimeout) {
        clearTimeout(draftPersistTimeout);
        draftPersistTimeout = null;
    }
    resetScheduleDate();

    try {
        await initEditor();
    } catch (err) {
        console.error('Editor init failed', err);
        showToast("Nie udało się załadować edytora wiadomości.", "error");
        return;
    }
    setupForms();
    setupInlineSchedule();
    addCleanup(setupCollapsibleSchedulePanel('#view-new-campaign'));
    setupPresets();
    restoreCampaignDraft();
    draftPersistenceReady = true;
    fetchConfig();
    updateScheduledBadge(); // still useful to show badge on nav
}

export function destroy() {
    isActive = false;
    if (window.tinymce?.get(EDITOR_ELEMENT_ID)) {
        window.tinymce.remove(`#${EDITOR_ELEMENT_ID}`);
    }
    richEditor = null;
    if (delayFetchTimeout) {
        clearTimeout(delayFetchTimeout);
        delayFetchTimeout = null;
    }
    if (emailVerificationFetchTimeout) {
        clearTimeout(emailVerificationFetchTimeout);
        emailVerificationFetchTimeout = null;
    }
    if (draftPersistTimeout) {
        clearTimeout(draftPersistTimeout);
        draftPersistTimeout = null;
    }
    ccEmailChips = [];
    draftPersistenceReady = false;
    isApplyingDraftState = false;
    runCleanup();
}

function ensureTinyMCEAssets() {
    if (window.tinymce) return Promise.resolve();
    if (tinymceLoadPromise) return tinymceLoadPromise;

    tinymceLoadPromise = new Promise((resolve, reject) => {
        const existing = document.querySelector(`script[src="${TINYMCE_JS}"]`);
        if (existing) {
            existing.addEventListener('load', () => resolve(), { once: true });
            existing.addEventListener('error', () => reject(new Error('Failed to load TinyMCE')), { once: true });
            return;
        }

        const script = document.createElement('script');
        script.src = TINYMCE_JS;
        script.async = true;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error('Failed to load TinyMCE'));
        document.head.appendChild(script);
    });
    return tinymceLoadPromise;
}

async function initEditor() {
    await ensureTinyMCEAssets();
    if (!window.tinymce) {
        throw new Error('TinyMCE not available');
    }

    if (window.tinymce.get(EDITOR_ELEMENT_ID)) {
        window.tinymce.remove(`#${EDITOR_ELEMENT_ID}`);
    }

    const editors = await window.tinymce.init({
        selector: `#${EDITOR_ELEMENT_ID}`,
        license_key: 'gpl',
        min_height: 360,
        max_height: 1200,
        menubar: 'file edit view insert format table tools help',
        branding: false,
        promotion: false,
        resize: false,
        convert_urls: false,
        relative_urls: false,
        remove_script_host: false,
        elementpath: false,
        plugins: 'autoresize advlist autolink lists link image charmap preview searchreplace visualblocks code fullscreen insertdatetime table help wordcount',
        toolbar: 'undo redo | blocks fontfamily fontsize | bold italic underline strikethrough forecolor backcolor | alignleft aligncenter alignright alignjustify | bullist numlist outdent indent | link image table | removeformat code fullscreen',
        paste_data_images: true,
        automatic_uploads: false,
        images_file_types: 'jpeg,jpg,jpe,png,gif,webp',
        file_picker_types: 'image',
        file_picker_callback: (callback, value, meta) => {
            if (meta.filetype !== 'image') return;

            const input = document.createElement('input');
            input.type = 'file';
            input.accept = 'image/png,image/jpeg,image/gif,image/webp';
            input.onchange = () => {
                const file = input.files?.[0];
                if (!file) return;

                const reader = new FileReader();
                reader.onload = () => callback(String(reader.result || ''), { alt: file.name, title: file.name });
                reader.readAsDataURL(file);
            };
            input.click();
        },
        extended_valid_elements: '*[*]',
        valid_children: '+body[style]',
        directionality: 'ltr',
        forced_root_block_attrs: { dir: 'ltr' },
        content_style: [
            'html, body { direction: ltr; }',
            'body { font-family: Arial, sans-serif; font-size: 14px; line-height: 1.5; text-align: left; }',
            'p, div, li, td, th { direction: ltr; text-align: left; unicode-bidi: plaintext; }'
        ].join(' '),
        setup: (editor) => {
            const enforceLtrDirection = () => {
                const doc = editor.getDoc?.();
                const body = editor.getBody?.();
                if (doc?.documentElement) {
                    doc.documentElement.setAttribute('dir', 'ltr');
                }
                if (body) {
                    body.setAttribute('dir', 'ltr');
                    body.style.direction = 'ltr';
                    if (!body.style.textAlign) body.style.textAlign = 'left';
                }
            };

            editor.on('init setcontent', enforceLtrDirection);
            editor.on('change keyup setcontent', () => {
                applySendButtonState();
                scheduleDraftPersist();
            });
        }
    });

    richEditor = Array.isArray(editors) ? editors[0] : window.tinymce.get(EDITOR_ELEMENT_ID);
    if (!richEditor) {
        throw new Error('Editor init failed');
    }

    setupCCHistory();
}

function getEditorText() {
    if (!richEditor) return '';
    return String(richEditor.getContent({ format: 'text' }) || '').replace(/\u00a0/g, ' ').trim();
}

function getEditorHtml() {
    if (!richEditor) return '';
    const html = String(richEditor.getContent({ format: 'html' }) || '').trim();
    return html === '<p>&nbsp;</p>' ? '' : html;
}

function setEditorHtml(value, options = {}) {
    if (!richEditor) return;
    const shouldFocus = options.focus !== false;
    richEditor.setContent(value || '', { format: 'html' });
    if (shouldFocus) {
        richEditor.focus();
    }
    if (shouldFocus && richEditor.selection?.select && richEditor.selection?.collapse && richEditor.getBody) {
        richEditor.selection.select(richEditor.getBody(), true);
        richEditor.selection.collapse(false);
    }
}

async function insertCompanySignature() {
    const currentHtml = getEditorHtml();
    if (currentHtml.includes(SIGNATURE_TEMPLATE_MARKER)) {
        showToast("Podpis jest już dodany.", "warning");
        return;
    }

    try {
        const res = await fetch(SIGNATURE_TEMPLATE_URL, { cache: 'no-store' });
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }

        const signatureHtml = (await res.text()).trim();
        if (!signatureHtml) {
            throw new Error("Pusty szablon podpisu");
        }

        const separator = currentHtml ? '<p><br></p>' : '';
        if (richEditor.insertContent) {
            richEditor.focus();
            richEditor.selection.select(richEditor.getBody(), true);
            richEditor.selection.collapse(false);
            richEditor.insertContent(`${separator}${signatureHtml}`);
        } else {
            setEditorHtml(`${currentHtml}${separator}${signatureHtml}`);
        }
        showToast("Podpis został wstawiony.", "success");
    } catch (err) {
        console.error('Signature insert failed', err);
        showToast("Nie udało się wstawić podpisu.", "error");
    }
}

async function setupCCHistory() {
    try {
        const res = await fetch(`${API_URL}/cc-history`);
        if (res.ok) {
            const emails = await res.json();
            const datalist = document.getElementById('cc-history');
            if (datalist) {
                datalist.innerHTML = emails.map(e => `<option value="${e}">`).join('');
            }
        }
    } catch (err) {
        console.error("Failed to load CC history", err);
    }
}

async function saveCCHistory(emails) {
    // Logic to save CC history is handled on backend side mostly or we can push it
    // But here we just re-fetch or rely on backend to update history from sent emails
}

function withDraftPersistencePaused(callback) {
    const previousState = isApplyingDraftState;
    isApplyingDraftState = true;
    try {
        return callback();
    } finally {
        isApplyingDraftState = previousState;
    }
}

function removeCampaignDraft() {
    try {
        localStorage.removeItem(NEW_CAMPAIGN_DRAFT_KEY);
    } catch (err) {
        console.error('Failed to remove campaign draft', err);
    }
}

function readCampaignDraft() {
    try {
        const raw = localStorage.getItem(NEW_CAMPAIGN_DRAFT_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') {
            throw new Error('Invalid draft payload');
        }
        return parsed;
    } catch (err) {
        console.error('Failed to read campaign draft', err);
        removeCampaignDraft();
        return null;
    }
}

function getActiveSendMode() {
    return document.querySelector('.schedule-mode-tile.active')?.dataset.mode || 'at_once';
}

function getIntervalInputState(id) {
    const input = document.getElementById(id);
    const config = INTERVAL_INPUT_CONFIG[id];
    return {
        value: String(input?.value ?? config?.fallback ?? ''),
        unit: input ? getCurrentUnit(input) : (config?.defaultUnit || 'minute')
    };
}

function buildDraftFileSnapshot(fileItem) {
    const fileMeta = fileItem?.file || {};
    const name = String(fileMeta.name || '').trim();
    if (!name || !fileItem?.uploadId) return null;

    return {
        id: String(fileItem.id || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
        file: {
            name,
            size: Number(fileMeta.size) || 0,
            type: String(fileMeta.type || '')
        },
        email: String(fileItem.email || ''),
        subject: String(fileItem.subject || ''),
        subjectEdited: Boolean(fileItem.subjectEdited),
        status: 'uploaded',
        uploadId: String(fileItem.uploadId),
        sha256: fileItem.sha256 ? String(fileItem.sha256) : null,
        errorMessage: String(fileItem.errorMessage || '')
    };
}

function buildCampaignDraftPayload() {
    return {
        version: 1,
        subject: String(getSubjectInput()?.value || ''),
        body: getEditorHtml(),
        ccEmails: [...ccEmailChips],
        pendingCCInput: String(getCCEmailInput()?.value || ''),
        schedule: {
            scheduledFor: scheduledDate.toISOString(),
            useNowPreset: isNowPresetActive()
        },
        sendMode: getActiveSendMode(),
        intervalInputs: Object.keys(INTERVAL_INPUT_CONFIG).reduce((acc, id) => {
            acc[id] = getIntervalInputState(id);
            return acc;
        }, {}),
        files: selectedFiles
            .map(buildDraftFileSnapshot)
            .filter(Boolean),
        pendingUploadCount: selectedFiles.filter(file => !file?.uploadId).length,
        savedAt: new Date().toISOString()
    };
}

function hasMeaningfulDraftContent(draft) {
    if (!draft || typeof draft !== 'object') return false;
    const hasFiles = Array.isArray(draft.files) && draft.files.length > 0;
    const hasCC = Array.isArray(draft.ccEmails) && draft.ccEmails.length > 0;
    return Boolean(normalizeSpaces(draft.subject || ''))
        || Boolean(String(draft.body || '').trim())
        || hasCC
        || Boolean(String(draft.pendingCCInput || '').trim())
        || hasFiles
        || Number(draft.pendingUploadCount || 0) > 0
        || String(draft.sendMode || 'at_once') !== 'at_once'
        || draft.schedule?.useNowPreset === false;
}

function persistCampaignDraft({ immediate = false } = {}) {
    if (!draftPersistenceReady || isApplyingDraftState || !isActive) return;

    const writeDraft = () => {
        if (!draftPersistenceReady || isApplyingDraftState || !isActive) return;

        const draft = buildCampaignDraftPayload();
        try {
            if (!hasMeaningfulDraftContent(draft)) {
                localStorage.removeItem(NEW_CAMPAIGN_DRAFT_KEY);
                return;
            }
            localStorage.setItem(NEW_CAMPAIGN_DRAFT_KEY, JSON.stringify(draft));
        } catch (err) {
            console.error('Failed to persist campaign draft', err);
        }
    };

    if (immediate) {
        if (draftPersistTimeout) {
            clearTimeout(draftPersistTimeout);
            draftPersistTimeout = null;
        }
        writeDraft();
        return;
    }

    if (draftPersistTimeout) {
        clearTimeout(draftPersistTimeout);
    }
    draftPersistTimeout = setTimeout(() => {
        draftPersistTimeout = null;
        writeDraft();
    }, DRAFT_PERSIST_DEBOUNCE_MS);
}

function scheduleDraftPersist() {
    persistCampaignDraft();
}

function restoreDraftFileItem(snapshot) {
    const name = String(snapshot?.file?.name || snapshot?.filename || '').trim();
    if (!name) return null;

    return {
        id: String(snapshot.id || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
        file: {
            name,
            size: Number(snapshot?.file?.size) || 0,
            type: String(snapshot?.file?.type || '')
        },
        email: String(snapshot?.email || ''),
        subject: String(snapshot?.subject || ''),
        subjectEdited: Boolean(snapshot?.subjectEdited),
        status: snapshot?.uploadId ? 'uploaded' : 'error',
        progress: snapshot?.uploadId ? 100 : 0,
        uploadId: snapshot?.uploadId ? String(snapshot.uploadId) : null,
        sha256: snapshot?.sha256 ? String(snapshot.sha256) : null,
        errorMessage: String(snapshot?.errorMessage || '')
    };
}

function setIntervalInputState(id, state = {}) {
    const input = document.getElementById(id);
    const select = document.querySelector(`.unit-select[data-input="${id}"]`);
    const config = INTERVAL_INPUT_CONFIG[id];
    if (!input || !config) return;

    const unit = UNIT_SECONDS[state?.unit]
        ? state.unit
        : (select?.dataset.defaultUnit || config.defaultUnit || 'minute');

    input.dataset.unit = unit;
    updateInputConstraints(input);
    if (select) {
        setUnitSelectLabel(select, unit);
        setActiveUnitOption(select, unit);
    }

    const rawValue = state?.value;
    if (rawValue !== undefined && rawValue !== null && String(rawValue).trim() !== '') {
        input.value = String(rawValue);
    } else if (input.defaultValue) {
        input.value = input.defaultValue;
    } else {
        input.value = String(config.fallback ?? '');
    }

    syncIntervalInputValue(input);
}

function resetIntervalInputsToDefault() {
    Object.keys(INTERVAL_INPUT_CONFIG).forEach(id => {
        const input = document.getElementById(id);
        const select = document.querySelector(`.unit-select[data-input="${id}"]`);
        setIntervalInputState(id, {
            value: input?.defaultValue ?? INTERVAL_INPUT_CONFIG[id]?.fallback ?? '',
            unit: select?.dataset.defaultUnit || INTERVAL_INPUT_CONFIG[id]?.defaultUnit || 'minute'
        });
    });
}

function setSendMode(mode, options = {}) {
    const nextMode = ['at_once', 'interval', 'duration'].includes(mode) ? mode : 'at_once';
    const shouldRender = options.render !== false;

    document.querySelectorAll('.schedule-mode-tile').forEach(tile => {
        tile.classList.toggle('active', tile.dataset.mode === nextMode);
    });
    document.getElementById('interval-fields')?.classList.toggle('hidden', nextMode !== 'interval');
    document.getElementById('duration-fields')?.classList.toggle('hidden', nextMode !== 'duration');

    if (shouldRender) {
        renderFileList();
    } else {
        applySendButtonState();
    }

    return nextMode;
}

function restoreCampaignDraft() {
    const draft = readCampaignDraft();
    if (!draft) return;

    withDraftPersistencePaused(() => {
        const subjectInput = getSubjectInput();
        if (subjectInput) {
            subjectInput.value = String(draft.subject || '');
        }

        setEditorHtml(draft.body || '', { focus: false });
        setSerializedCCEmails(Array.isArray(draft.ccEmails) ? draft.ccEmails.join(', ') : draft.ccEmails || '');

        const ccInput = getCCEmailInput();
        if (ccInput) {
            ccInput.value = String(draft.pendingCCInput || '');
        }
        refreshCCEmailValidationUI();

        Object.keys(INTERVAL_INPUT_CONFIG).forEach(id => {
            setIntervalInputState(id, draft.intervalInputs?.[id]);
        });

        setSendMode(draft.sendMode, { render: false });

        if (draft.schedule?.useNowPreset) {
            const nowBtn = document.querySelector('.time-preset-btn[data-time="now"]');
            if (nowBtn) {
                selectTimePreset(nowBtn);
            }
        } else if (draft.schedule?.scheduledFor) {
            const restoredDate = new Date(draft.schedule.scheduledFor);
            if (!Number.isNaN(restoredDate.getTime())) {
                scheduledDate = restoredDate;
                scheduledDate.setSeconds(0);
                scheduledDate.setMilliseconds(0);
            }
            document.querySelectorAll('.time-preset-btn').forEach(btn => btn.classList.remove('active'));
            renderInlineCalendar();
            renderInlineTime();
            updateSendButtonLabel();
        }

        selectedFiles = Array.isArray(draft.files)
            ? draft.files.map(restoreDraftFileItem).filter(Boolean)
            : [];
        uploadQueue = [];
        refreshFileSubjects();
        renderFileList();
    });

    if (hasMeaningfulDraftContent(draft)) {
        showToast("Przywrócono szkic kampanii.", "success");
    }
    if (Number(draft.pendingUploadCount || 0) > 0) {
        showToast("Część plików była jeszcze wgrywana. Dodaj je ponownie.", "warning");
    }
}

function resetNewCampaignForm() {
    withDraftPersistencePaused(() => {
        selectedFiles = [];
        uploadQueue = [];
        cachedDelays = [];
        emailVerificationStatuses = new Map();

        const subjectInput = getSubjectInput();
        if (subjectInput) {
            subjectInput.value = '';
        }

        setSerializedCCEmails('');
        const ccInput = getCCEmailInput();
        if (ccInput) {
            ccInput.value = '';
        }
        refreshCCEmailValidationUI();

        setEditorHtml('', { focus: false });
        resetIntervalInputsToDefault();
        setSendMode('at_once', { render: false });
        setDelayValidationState(true, 'at_once');

        const nowBtn = document.querySelector('.time-preset-btn[data-time="now"]');
        if (nowBtn) {
            selectTimePreset(nowBtn);
        } else {
            scheduledDate = getNowRoundedToMinute();
            renderInlineCalendar();
            renderInlineTime();
            updateSendButtonLabel();
        }

        renderFileList();
    });

    removeCampaignDraft();
    applySendButtonState();
}

/* --- Form & File Logic --- */

function getCCEmailInput() {
    return document.getElementById('cc-emails-input');
}

function getCCHiddenInput() {
    return document.getElementById('cc-emails-hidden');
}

function getCCEmailField() {
    return document.getElementById('cc-email-field');
}

function getCCEmailChipList() {
    return document.getElementById('cc-email-chip-list');
}

function getCCEmailError() {
    return document.getElementById('cc-emails-error');
}

function normalizeCCEmailTokens(values) {
    return values
        .map(value => normalizeEmail(value))
        .filter(Boolean);
}

function parseSerializedCCEmails(value) {
    return normalizeCCEmailTokens(String(value || '').split(/[,\s;]+/));
}

function serializeCCEmails() {
    return ccEmailChips.join(', ');
}

function syncCCHiddenInput() {
    const hiddenInput = getCCHiddenInput();
    if (hiddenInput) {
        hiddenInput.value = serializeCCEmails();
    }
}

function setCCEmailValues(values) {
    const seen = new Set();
    ccEmailChips = [];

    normalizeCCEmailTokens(values).forEach(email => {
        if (seen.has(email)) return;
        seen.add(email);
        ccEmailChips.push(email);
    });

    syncCCHiddenInput();
    renderCCEmailChips();
    requestEmailVerificationStatusUpdate();
    scheduleDraftPersist();
}

function addCCEmailValues(values) {
    let changed = false;
    const seen = new Set(ccEmailChips);

    normalizeCCEmailTokens(values).forEach(email => {
        if (seen.has(email)) return;
        seen.add(email);
        ccEmailChips.push(email);
        changed = true;
    });

    if (changed) {
        syncCCHiddenInput();
        renderCCEmailChips();
        requestEmailVerificationStatusUpdate();
        scheduleDraftPersist();
    }

    return changed;
}

function removeCCEmailAt(index) {
    if (!Number.isInteger(index) || index < 0 || index >= ccEmailChips.length) return;
    ccEmailChips.splice(index, 1);
    syncCCHiddenInput();
    renderCCEmailChips();
    requestEmailVerificationStatusUpdate();
    applySendButtonState();
    scheduleDraftPersist();
}

function extractDelimitedCCEmails(rawValue) {
    const source = String(rawValue || '');
    const hasTrailingSeparator = /[,\n;]+$/.test(source);
    const parts = source
        .split(/[,\n;]+/)
        .map(part => part.trim())
        .filter(Boolean);

    if (!parts.length) {
        return { tokens: [], remainder: '' };
    }

    if (hasTrailingSeparator) {
        return { tokens: parts, remainder: '' };
    }

    return {
        tokens: parts.slice(0, -1),
        remainder: parts[parts.length - 1] || ''
    };
}

function getPendingCCEmailValue() {
    return String(getCCEmailInput()?.value || '').trim();
}

function getInvalidCCEmails() {
    return ccEmailChips.filter(email => !isValidEmail(email));
}

function getUnverifiedCCEmails() {
    return ccEmailChips.filter(email => isValidEmail(email) && getEmailVerificationState(email) === 'unverified');
}

function areCCEmailsVerified() {
    return ccEmailChips.every(email => getEmailVerificationState(email) === 'verified');
}

function refreshCCEmailValidationUI() {
    const field = getCCEmailField();
    const input = getCCEmailInput();
    const errorEl = getCCEmailError();
    const invalidEmails = getInvalidCCEmails();
    const unverifiedEmails = getUnverifiedCCEmails();
    const pendingValue = getPendingCCEmailValue();
    const pendingInvalid = Boolean(pendingValue) && !isValidEmail(pendingValue);
    const hasError = invalidEmails.length > 0 || unverifiedEmails.length > 0 || pendingInvalid;

    field?.classList.toggle('invalid', hasError);
    if (input) {
        input.setAttribute('aria-invalid', String(hasError));
    }

    if (!errorEl) return;

    if (!hasError) {
        errorEl.textContent = '';
        errorEl.classList.add('hidden');
        return;
    }

    if (invalidEmails.length > 0) {
        errorEl.textContent = `Nieprawidłowe adresy DW: ${invalidEmails.join(', ')}`;
    } else if (unverifiedEmails.length > 0) {
        errorEl.textContent = `Adresy DW spoza bazy: ${unverifiedEmails.join(', ')}`;
    } else {
        errorEl.textContent = 'Podaj poprawny adres email w polu DW.';
    }
    errorEl.classList.remove('hidden');
}

function getCCEmailChipStatusMarkup(email) {
    if (!isValidEmail(email)) {
        return `
            <span class="cc-email-chip-status invalid" title="Nieprawidłowy email">
                ${WARNING_ICON_SVG}
            </span>
        `;
    }

    const verification = getVerificationPresentation(email);
    if (verification.iconType === 'verified') {
        return `
            <span class="cc-email-chip-status verified" title="Email zweryfikowany">
                ${CHECK_ICON_SVG}
            </span>
        `;
    }

    if (verification.iconType === 'checking') {
        return `
            <span class="cc-email-chip-status checking" title="Sprawdzanie statusu">
                <span class="email-status-spinner"></span>
            </span>
        `;
    }

    const encodedEmail = encodeURIComponent(email);
    return `
        <button type="button" class="cc-email-chip-status-btn unverified" data-cc-email="${encodedEmail}" title="Dodaj email do zweryfikowanych">
            ${WARNING_ICON_SVG}
        </button>
    `;
}

function renderCCEmailChips() {
    const chipList = getCCEmailChipList();
    if (chipList) {
        chipList.innerHTML = ccEmailChips.map((email, index) => {
            const safeEmail = escapeHTML(email);
            let chipClass = 'is-invalid';
            if (isValidEmail(email)) {
                const verification = getVerificationPresentation(email);
                if (verification.iconType === 'verified') chipClass = 'is-verified';
                else if (verification.iconType === 'checking') chipClass = 'is-checking';
                else chipClass = 'is-unverified';
            }
            return `
                <span class="cc-email-chip ${chipClass}">
                    ${getCCEmailChipStatusMarkup(email)}
                    <span class="cc-email-chip-text" title="${safeEmail}">${safeEmail}</span>
                    <button type="button" class="cc-email-chip-remove" data-cc-index="${index}" aria-label="Usuń ${safeEmail}">
                        ×
                    </button>
                </span>
            `;
        }).join('');
    }

    getCCEmailField()?.classList.toggle('has-values', ccEmailChips.length > 0);
    refreshCCEmailValidationUI();
}

function commitCCEmailInput({ force = false } = {}) {
    const input = getCCEmailInput();
    if (!input) return false;

    const rawValue = String(input.value || '');
    let tokens = [];
    let remainder = '';

    if (force) {
        tokens = parseSerializedCCEmails(rawValue);
    } else {
        const extracted = extractDelimitedCCEmails(rawValue);
        tokens = normalizeCCEmailTokens(extracted.tokens);
        remainder = extracted.remainder;
    }

    const changed = addCCEmailValues(tokens);
    input.value = force ? '' : remainder;
    refreshCCEmailValidationUI();
    applySendButtonState();
    scheduleDraftPersist();
    return changed;
}

function areCCEmailsValid() {
    const invalidEmails = getInvalidCCEmails();
    if (invalidEmails.length > 0) return false;

    const pendingValue = getPendingCCEmailValue();
    if (!pendingValue) return true;
    return isValidEmail(pendingValue);
}

function getSerializedCCEmails() {
    syncCCHiddenInput();
    return getCCHiddenInput()?.value || '';
}

function setSerializedCCEmails(value) {
    const input = getCCEmailInput();
    if (input) {
        input.value = '';
    }
    setCCEmailValues(parseSerializedCCEmails(value));
    applySendButtonState();
    scheduleDraftPersist();
}

function setupCCEmailInput() {
    const field = getCCEmailField();
    const input = getCCEmailInput();
    if (!field || !input) return;

    input.setAttribute('aria-describedby', 'cc-emails-help cc-emails-error');

    field.addEventListener('click', (event) => {
        const verifyBtn = event.target.closest('.cc-email-chip-status-btn');
        if (verifyBtn instanceof HTMLButtonElement) {
            const email = decodeURIComponent(verifyBtn.dataset.ccEmail || '');
            showConfirmation(
                "Weryfikacja emaila",
                `Czy dodać <strong>${escapeHTML(email)}</strong> do zweryfikowanych maili?`,
                async () => {
                    await verifyEmailAddress(email);
                },
                { allowHtml: true }
            );
            input.focus();
            return;
        }

        const removeBtn = event.target.closest('.cc-email-chip-remove');
        if (removeBtn instanceof HTMLButtonElement) {
            const index = Number.parseInt(removeBtn.dataset.ccIndex || '', 10);
            removeCCEmailAt(index);
            input.focus();
            return;
        }
        input.focus();
    });

    input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ',' || event.key === ';') {
            event.preventDefault();
            commitCCEmailInput({ force: true });
            return;
        }

        if (event.key === 'Tab' && input.value.trim()) {
            commitCCEmailInput({ force: true });
            return;
        }

        if (event.key === 'Backspace' && !input.value && ccEmailChips.length > 0) {
            event.preventDefault();
            removeCCEmailAt(ccEmailChips.length - 1);
        }
    });

    input.addEventListener('input', () => {
        commitCCEmailInput();
        refreshCCEmailValidationUI();
        applySendButtonState();
        scheduleDraftPersist();
    });

    input.addEventListener('blur', () => {
        commitCCEmailInput({ force: true });
        scheduleDraftPersist();
    });

    setCCEmailValues(parseSerializedCCEmails(getCCHiddenInput()?.value || ''));
}

function normalizeSpaces(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
}

function formatFileSize(bytes) {
    const size = Number(bytes) || 0;
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
    return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function getSubjectInput() {
    return document.querySelector('input[name="subject"]');
}

function getPersonalizationTokenButtons() {
    return Array.from(document.querySelectorAll('.subject-token-btn'));
}

function findPersonalizationToken(subject) {
    const value = String(subject || '');
    let matchedToken = null;
    let matchedIndex = Infinity;
    PERSONALIZATION_TOKENS.forEach(token => {
        const idx = value.indexOf(token);
        if (idx !== -1 && idx < matchedIndex) {
            matchedToken = token;
            matchedIndex = idx;
        }
    });
    return matchedToken;
}

function hasPersonalizationToken(subject) {
    return Boolean(findPersonalizationToken(subject));
}

function dispatchSubjectInputEvent(input) {
    if (!input) return;
    input.dispatchEvent(new Event('input', { bubbles: true }));
}

function findPersonalizationTokenRanges(value) {
    const ranges = [];
    PERSONALIZATION_TOKENS.forEach(token => {
        let index = value.indexOf(token);
        while (index !== -1) {
            ranges.push({ token, start: index, end: index + token.length });
            index = value.indexOf(token, index + token.length);
        }
    });
    ranges.sort((a, b) => a.start - b.start);
    return ranges;
}

function removeTokenRangesFromInput(input, ranges, cursorStart) {
    if (!input || !ranges.length) return false;

    let nextValue = input.value;
    let nextCursor = cursorStart;
    ranges
        .slice()
        .sort((a, b) => b.start - a.start)
        .forEach(range => {
            nextValue = `${nextValue.slice(0, range.start)}${nextValue.slice(range.end)}`;
            if (nextCursor > range.start) {
                nextCursor = Math.max(range.start, nextCursor - (range.end - range.start));
            }
        });

    input.value = nextValue;
    input.setSelectionRange(nextCursor, nextCursor);
    dispatchSubjectInputEvent(input);
    return true;
}

function handleSubjectTokenDeletion(event) {
    if (event.key !== 'Backspace' && event.key !== 'Delete') return;

    const input = event.target;
    if (!(input instanceof HTMLInputElement)) return;

    const value = input.value || '';
    const ranges = findPersonalizationTokenRanges(value);
    if (!ranges.length) return;

    const selectionStart = input.selectionStart ?? 0;
    const selectionEnd = input.selectionEnd ?? selectionStart;

    if (selectionStart !== selectionEnd) {
        const overlaps = ranges.filter(range => selectionStart < range.end && selectionEnd > range.start);
        if (!overlaps.length) return;
        event.preventDefault();
        removeTokenRangesFromInput(input, overlaps, selectionStart);
        return;
    }

    const matchedRange = ranges.find(range => {
        if (event.key === 'Backspace') {
            return selectionStart > range.start && selectionStart <= range.end;
        }
        return selectionStart >= range.start && selectionStart < range.end;
    });
    if (!matchedRange) return;

    event.preventDefault();
    removeTokenRangesFromInput(input, [matchedRange], matchedRange.start);
}

function insertTokenAtCursor(input, token) {
    if (!input || !token) return;
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    const before = input.value.slice(0, start);
    const after = input.value.slice(end);
    const leftSpacer = before && !/\s$/.test(before) ? ' ' : '';
    const rightSpacer = after && !/^\s/.test(after) ? ' ' : '';
    const insertValue = `${leftSpacer}${token}${rightSpacer}`;

    input.value = `${before}${insertValue}${after}`;
    const nextCaret = before.length + insertValue.length;
    input.setSelectionRange(nextCaret, nextCaret);
}

function deriveNamePartsFromFilename(filename) {
    const basename = String(filename || '').split('/').pop() || '';
    const dotIndex = basename.lastIndexOf('.');
    const base = dotIndex >= 0 ? basename.slice(0, dotIndex) : basename;
    const trimmedBase = base.trim();
    if (!trimmedBase) return { firstName: '', surname: '' };

    const underscoreIndex = trimmedBase.lastIndexOf('_');
    if (underscoreIndex !== -1) {
        const afterUnderscore = trimmedBase.slice(underscoreIndex + 1).trim();
        if (afterUnderscore) {
            const nameParts = afterUnderscore.split(/\s+/).filter(Boolean);
            if (nameParts.length >= 2) {
                return {
                    firstName: nameParts[nameParts.length - 1],
                    surname: nameParts.slice(0, -1).join(' ')
                };
            }
            return { firstName: '', surname: nameParts[0] || '' };
        }
    }

    const parts = trimmedBase.split(/[.\s_-]+/).filter(Boolean);
    if (parts.length === 0) return { firstName: '', surname: '' };
    if (parts.length === 1) return { firstName: '', surname: parts[0] };
    return {
        firstName: parts[0],
        surname: parts[parts.length - 1]
    };
}

function deriveNamePartsFromEmail(email) {
    const localPart = String(email || '').split('@')[0] || '';
    if (!localPart) return { firstName: '', surname: '' };
    const parts = localPart.split(/[._-]+/).filter(Boolean);
    if (parts.length === 0) return { firstName: '', surname: '' };
    if (parts.length === 1) return { firstName: '', surname: parts[0] };
    return {
        firstName: parts[0],
        surname: parts[parts.length - 1]
    };
}

function getRecipientNameParts(fileItem) {
    const fromFile = deriveNamePartsFromFilename(fileItem?.file?.name);
    if (fromFile.firstName || fromFile.surname) return fromFile;
    return deriveNamePartsFromEmail(fileItem?.email);
}

function buildRecipientSubject(template, fileItem) {
    if (!template) return '';
    if (!hasPersonalizationToken(template)) return template;

    const { firstName, surname } = getRecipientNameParts(fileItem);
    const values = {
        [PERSONALIZATION_FIELDS.surname.token]: surname || '',
        [PERSONALIZATION_FIELDS.first_name.token]: firstName || ''
    };
    let result = String(template || '');
    Object.entries(values).forEach(([token, value]) => {
        result = result.replaceAll(token, value);
    });

    return normalizeSpaces(result);
}

function getSubjectTemplate() {
    const subjectInput = getSubjectInput();
    if (!subjectInput) return '';
    return String(subjectInput.value || '');
}

function refreshFileSubjects(force = false) {
    const template = getSubjectTemplate();
    selectedFiles.forEach(fileItem => {
        if (!force && fileItem.subjectEdited) return;
        fileItem.subject = buildRecipientSubject(template, fileItem);
        if (force) fileItem.subjectEdited = false;
    });
}

function normalizeEmail(value) {
    return String(value || '').trim().toLowerCase();
}

function getEmailVerificationState(email) {
    if (!isValidEmail(email)) return 'invalid';
    return emailVerificationStatuses.get(normalizeEmail(email)) || 'checking';
}

function getVerificationPresentation(email) {
    const state = getEmailVerificationState(email);
    if (state === 'verified') {
        return {
            inputClass: 'email-verified',
            iconType: 'verified',
        };
    }
    if (state === 'unverified') {
        return {
            inputClass: 'email-unverified',
            iconType: 'unverified',
        };
    }
    if (state === 'checking') {
        return {
            inputClass: 'email-checking',
            iconType: 'checking',
        };
    }
    return {
        inputClass: 'email-unverified',
        iconType: 'unverified',
    };
}

function requestEmailVerificationStatusUpdate(delayMs = 150) {
    if (emailVerificationFetchTimeout) clearTimeout(emailVerificationFetchTimeout);
    const delay = Number.isFinite(delayMs) ? Math.max(0, delayMs) : 150;
    emailVerificationFetchTimeout = setTimeout(fetchEmailVerificationStatuses, delay);
}

async function fetchEmailVerificationStatuses() {
    if (!isActive) return;

    const requestedEmails = Array.from(new Set(
        [
            ...selectedFiles.map(file => normalizeEmail(file.email)),
            ...ccEmailChips.map(email => normalizeEmail(email))
        ]
            .filter(email => isValidEmail(email))
    ));

    if (requestedEmails.length === 0) {
        if (emailVerificationStatuses.size > 0) {
            emailVerificationStatuses = new Map();
            renderCCEmailChips();
            renderFileListWithDelays();
        } else {
            renderCCEmailChips();
            applySendButtonState();
        }
        return;
    }

    const requestedSet = new Set(requestedEmails);
    emailVerificationStatuses.forEach((_status, email) => {
        if (!requestedSet.has(email)) {
            emailVerificationStatuses.delete(email);
        }
    });
    requestedEmails.forEach(email => {
        if (!emailVerificationStatuses.has(email)) {
            emailVerificationStatuses.set(email, 'checking');
        }
    });

    renderCCEmailChips();
    renderFileListWithDelays();

    const requestId = ++emailVerificationRequestSeq;
    try {
        const res = await fetch(`${API_URL}/verified-emails/check`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ emails: requestedEmails })
        });
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }

        const data = await res.json();
        if (!isActive || requestId !== emailVerificationRequestSeq) return;

        const statuses = data.statuses || {};
        requestedEmails.forEach(email => {
            emailVerificationStatuses.set(email, statuses[email] ? 'verified' : 'unverified');
        });
    } catch (err) {
        console.error('Failed to check verified emails:', err);
        if (!isActive || requestId !== emailVerificationRequestSeq) return;
        requestedEmails.forEach(email => {
            if (emailVerificationStatuses.get(email) === 'checking') {
                emailVerificationStatuses.set(email, 'unverified');
            }
        });
    }

    renderCCEmailChips();
    renderFileListWithDelays();
}

async function verifyEmailAddress(email) {
    const normalized = normalizeEmail(email);
    if (!isValidEmail(normalized)) {
        showToast("Podaj prawidłowy email.", "warning");
        return;
    }

    emailVerificationRequestSeq += 1;
    if (emailVerificationFetchTimeout) {
        clearTimeout(emailVerificationFetchTimeout);
        emailVerificationFetchTimeout = null;
    }

    try {
        const res = await fetch(`${API_URL}/verified-emails`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: normalized })
        });

        if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.detail || "Nie udało się zweryfikować emaila");
        }

        emailVerificationStatuses.set(normalized, 'verified');
        renderCCEmailChips();
        renderFileListWithDelays();
        showToast("Email został zweryfikowany.", "success");
        window.dispatchEvent(new CustomEvent('verified-emails:changed'));
    } catch (err) {
        console.error(err);
        showToast("Błąd: " + err.message, "error");
    }
}

function getFileCountLabel(count) {
    const mod10 = count % 10;
    const mod100 = count % 100;
    if (count === 1) return 'plik';
    if (mod10 >= 2 && mod10 <= 4 && !(mod100 >= 12 && mod100 <= 14)) return 'pliki';
    return 'plików';
}

function updateFileListLabel() {
    if (!isActive) return;
    const label = document.getElementById("file-list-label");
    if (!label) return;
    const count = selectedFiles.length;
    label.textContent = `Lista Odbiorców (${count} ${getFileCountLabel(count)})`;
}

function setupForms() {
    const fileInput = document.getElementById("file-input");
    const dropArea = document.getElementById("drop-area");
    const subjectInput = getSubjectInput();
    const personalizationTokenButtons = getPersonalizationTokenButtons();
    const clearDraftBtn = document.getElementById('btn-clear-campaign-draft');

    setupCCEmailInput();
    updateFileListLabel();
    refreshFileSubjects(true);
    applySendButtonState();
    addGlobalListener(window, 'verified-emails:changed', () => {
        requestEmailVerificationStatusUpdate();
    });

    if (subjectInput) {
        subjectInput.addEventListener('keydown', handleSubjectTokenDeletion);
        subjectInput.addEventListener('input', () => {
            refreshFileSubjects();
            renderFileList();
            scheduleDraftPersist();
        });
    }

    if (personalizationTokenButtons.length) {
        personalizationTokenButtons.forEach(button => {
            button.addEventListener('click', () => {
                if (!subjectInput) return;
                const token = button.dataset.token;
                if (!PERSONALIZATION_TOKENS.includes(token)) return;
                insertTokenAtCursor(subjectInput, token);

                subjectInput.focus();
                dispatchSubjectInputEvent(subjectInput);
            });
        });
    }

    if (dropArea) {
        ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(eventName => {
            dropArea.addEventListener(eventName, preventDefaults, false);
        });

        function preventDefaults(e) {
            e.preventDefault();
            e.stopPropagation();
        }

        ['dragenter', 'dragover'].forEach(eventName => {
            dropArea.addEventListener(eventName, highlight, false);
        });

        ['dragleave', 'drop'].forEach(eventName => {
            dropArea.addEventListener(eventName, unhighlight, false);
        });

        function highlight(e) {
            dropArea.classList.add('highlight');
        }

        function unhighlight(e) {
            dropArea.classList.remove('highlight');
        }

        dropArea.addEventListener('drop', handleDrop, false);

        function handleDrop(e) {
            const dt = e.dataTransfer;
            const files = dt.files;
            handleFiles(files);
        }
    }

    fileInput.addEventListener("change", (e) => {
        handleFiles(e.target.files);
        fileInput.value = "";
    });

    // Expose file helper to window so onclick works in generated HTML
    window.removeFile = (id) => {
        selectedFiles = selectedFiles.filter(f => f.id !== id);
        renderFileList();
        scheduleDraftPersist();
    };

    window.updateFileEmail = (id, newEmail) => {
        const f = selectedFiles.find(f => f.id === id);
        if (f) {
            f.email = newEmail;
            const template = getSubjectTemplate();
            if (!f.subjectEdited && hasPersonalizationToken(template)) {
                f.subject = buildRecipientSubject(template, f);
            }
        }

        const subjectInput = Array.from(document.querySelectorAll('input.file-subject-input'))
            .find(input => input.dataset.fileId === id);
        if (subjectInput && f && subjectInput.value !== (f.subject || '')) {
            subjectInput.value = f.subject || '';
        }

        const emailInput = Array.from(document.querySelectorAll('input.file-email-input'))
            .find(input => input.dataset.fileId === id);
        if (emailInput && f) {
            const verification = getVerificationPresentation(f.email);
            emailInput.classList.remove('email-verified', 'email-unverified', 'email-checking');
            if (verification.inputClass) {
                emailInput.classList.add(verification.inputClass);
            }
        }

        applySendButtonState();
        requestEmailVerificationStatusUpdate(EMAIL_VERIFICATION_TYPING_DEBOUNCE_MS);
        scheduleDraftPersist();
    };

    window.updateFileSubject = (id, newSubject) => {
        const f = selectedFiles.find(f => f.id === id);
        if (f) {
            f.subject = newSubject;
            f.subjectEdited = true;
        }
        applySendButtonState();
        scheduleDraftPersist();
    };

    window.verifyFileEmail = (id) => {
        const fileItem = selectedFiles.find(f => f.id === id);
        if (!fileItem) return;

        const email = normalizeEmail(fileItem.email);
        if (!isValidEmail(email)) {
            showToast("Podaj poprawny email przed weryfikacją.", "warning");
            return;
        }

        showConfirmation(
            "Weryfikacja emaila",
            `Czy dodać <strong>${escapeHTML(email)}</strong> do zweryfikowanych maili?`,
            async () => {
                await verifyEmailAddress(email);
            },
            { allowHtml: true }
        );
    };

    document.getElementById("btn-send-campaign").addEventListener("click", () => {
        submitCampaign();
    });

    clearDraftBtn?.addEventListener('click', () => {
        showConfirmation(
            "Wyczyść szkic",
            "Czy na pewno wyczyścić cały szkic kampanii?",
            () => {
                resetNewCampaignForm();
                showToast("Szkic kampanii został wyczyszczony.", "success");
            }
        );
    });

}

function handleFiles(files) {
    const subjectTemplate = getSubjectTemplate();

    Array.from(files).forEach(file => {
        const id = Date.now() + Math.random().toString(36).substring(7);
        const fileItem = {
            id,
            file,
            email: '',
            subject: '',
            subjectEdited: false,
            status: 'queued',
            progress: 0,
            uploadId: null,
            sha256: null,
            errorMessage: ''
        };
        fileItem.subject = buildRecipientSubject(subjectTemplate, fileItem);
        selectedFiles.push(fileItem);
        uploadQueue.push(fileItem);
    });

    renderFileList();
    scheduleDraftPersist();
    processUploadQueue();
}

async function processUploadQueue() {
    if (!isActive) return;
    while (activeUploads < MAX_PARALLEL_UPLOADS && uploadQueue.length > 0) {
        const fileItem = uploadQueue.shift();
        startUpload(fileItem);
    }
}

function startUpload(fileItem) {
    if (!fileItem) return;
    activeUploads += 1;

    fileItem.status = 'uploading';
    fileItem.progress = 10;
    renderFileList();
    scheduleDraftPersist();

    uploadSingleFile(fileItem)
        .finally(() => {
            activeUploads = Math.max(0, activeUploads - 1);
            renderFileList();
            if (isActive) {
                processUploadQueue();
            }
        });
}

async function uploadSingleFile(fileItem) {
    try {
        const formData = new FormData();
        formData.append('file', fileItem.file);
        formData.append('temp_id', fileItem.id);

        fileItem.progress = 30;
        renderFileList();

        const res = await fetch(`${API_URL}/pre-upload`, {
            method: 'POST',
            body: formData
        });

        fileItem.progress = 70;
        renderFileList();

        if (res.ok) {
            const data = await res.json();
            fileItem.email = data.email;
            fileItem.uploadId = data.upload_id;
            fileItem.sha256 = data.sha256;
            fileItem.errorMessage = '';
            if (!fileItem.subjectEdited) {
                const template = getSubjectTemplate();
                fileItem.subject = buildRecipientSubject(template, fileItem);
            }
            fileItem.status = 'uploaded';
            fileItem.progress = 100;
        } else {
            const errData = await res.json().catch(() => ({}));
            fileItem.status = 'error';
            fileItem.progress = 0;
            fileItem.errorMessage = errData.detail || 'Nie udało się wgrać pliku.';
        }
    } catch (err) {
        console.error('Upload error:', err);
        fileItem.status = 'error';
        fileItem.progress = 0;
        fileItem.errorMessage = 'Nie udało się wgrać pliku.';
    }
    scheduleDraftPersist();
}

// Cached delay data
let cachedDelays = [];
let delayFetchTimeout = null;

const UNIT_LABELS = {
    hour: 'godz',
    minute: 'min',
    second: 'sek'
};

const UNIT_SECONDS = {
    hour: 3600,
    minute: 60,
    second: 1
};

const INTERVAL_INPUT_CONFIG = {
    'interval-minutes': { baseSeconds: 60, defaultUnit: 'minute', fallback: 2 },
    'interval-variance': { baseSeconds: 1, defaultUnit: 'second', fallback: 30 },
    'duration-minutes': { baseSeconds: 60, defaultUnit: 'minute', fallback: 40 },
    'duration-variance': { baseSeconds: 1, defaultUnit: 'second', fallback: 30 }
};

let delayValidationState = {
    isValid: true,
    mode: null
};

function updateDelayValidationUI(sendMode, isValid) {
    const intervalFields = document.getElementById('interval-fields');
    const durationFields = document.getElementById('duration-fields');

    intervalFields?.classList.remove('invalid');
    durationFields?.classList.remove('invalid');

    if (!isValid) {
        if (sendMode === 'interval') intervalFields?.classList.add('invalid');
        if (sendMode === 'duration') durationFields?.classList.add('invalid');
    }
}

function setDelayValidationState(isValid, sendMode) {
    delayValidationState.isValid = isValid;
    delayValidationState.mode = sendMode || null;
    updateDelayValidationUI(sendMode, isValid);
    applySendButtonState();
}

function formatUnitValue(value) {
    if (!Number.isFinite(value)) return '';
    const rounded = Math.round(value);
    if (Math.abs(value - rounded) < 1e-6) return String(rounded);
    return value.toFixed(2).replace(/\.?0+$/, '');
}

function getCurrentUnit(input) {
    const config = INTERVAL_INPUT_CONFIG[input.id];
    return input.dataset.unit || config?.defaultUnit || 'minute';
}

function updateInputConstraints(input) {
    const config = INTERVAL_INPUT_CONFIG[input.id];
    if (!config) return;

    const unit = getCurrentUnit(input);
    input.removeAttribute('min');
    input.removeAttribute('max');
    input.step = unit === 'hour' ? '0.1' : '1';
}

function setUnitSelectLabel(select, unit) {
    const label = select.querySelector('.unit-label');
    if (label) label.textContent = UNIT_LABELS[unit] || unit;
}

function setActiveUnitOption(select, unit) {
    select.querySelectorAll('.unit-select-option').forEach(option => {
        option.classList.toggle('active', option.dataset.unit === unit);
    });
}

function getBaseValueFromInput(input) {
    const config = INTERVAL_INPUT_CONFIG[input.id];
    if (!config) return parseInt(input.value || '0', 10);

    const unit = getCurrentUnit(input);
    const raw = parseFloat(input.value);
    let baseValue = Number.isFinite(raw)
        ? (raw * UNIT_SECONDS[unit]) / config.baseSeconds
        : (config.fallback || 0);

    if (config.baseSeconds !== 60) {
        baseValue = Math.round(baseValue);
    }

    return baseValue;
}

function setDisplayValueFromBase(input, baseValue) {
    const config = INTERVAL_INPUT_CONFIG[input.id];
    if (!config) return;

    const unit = getCurrentUnit(input);
    const displayValue = (baseValue * config.baseSeconds) / UNIT_SECONDS[unit];
    input.value = formatUnitValue(displayValue);
}

function syncIntervalInputValue(input) {
    const baseValue = getBaseValueFromInput(input);
    setDisplayValueFromBase(input, baseValue);
    return baseValue;
}

function setupIntervalUnitSelects(onValueChange) {
    const selects = document.querySelectorAll('.unit-select');
    if (!selects.length) return;

    const closeAll = () => {
        selects.forEach(select => {
            const menu = select.querySelector('.unit-select-menu');
            const btn = select.querySelector('.unit-select-btn');
            if (menu) menu.classList.add('hidden');
            if (btn) btn.setAttribute('aria-expanded', 'false');
        });
    };

    addGlobalListener(document, 'click', (event) => {
        if (!event.target.closest('.unit-select')) closeAll();
    });

    addGlobalListener(document, 'keydown', (event) => {
        if (event.key === 'Escape') closeAll();
    });

    selects.forEach(select => {
        const inputId = select.dataset.input;
        const input = document.getElementById(inputId);
        const button = select.querySelector('.unit-select-btn');
        const menu = select.querySelector('.unit-select-menu');
        if (!input || !button || !menu) return;

        const config = INTERVAL_INPUT_CONFIG[input.id];
        const defaultUnit = select.dataset.defaultUnit || config?.defaultUnit || 'minute';
        input.dataset.unit = defaultUnit;
        updateInputConstraints(input);
        setUnitSelectLabel(select, defaultUnit);
        setActiveUnitOption(select, defaultUnit);

        button.addEventListener('click', (event) => {
            event.stopPropagation();
            const isExpanded = button.getAttribute('aria-expanded') === 'true';
            closeAll();
            if (!isExpanded) {
                menu.classList.remove('hidden');
                button.setAttribute('aria-expanded', 'true');
            }
        });

        select.querySelectorAll('.unit-select-option').forEach(option => {
            option.addEventListener('click', (event) => {
                event.stopPropagation();
                const nextUnit = option.dataset.unit;
                const baseValue = getBaseValueFromInput(input);
                input.dataset.unit = nextUnit;
                updateInputConstraints(input);
                setUnitSelectLabel(select, nextUnit);
                setActiveUnitOption(select, nextUnit);
                setDisplayValueFromBase(input, baseValue);
                closeAll();
                if (onValueChange) onValueChange();
            });
        });

        syncIntervalInputValue(input);
    });
}

function setupIntervalInputs(onValueChange) {
    Object.keys(INTERVAL_INPUT_CONFIG).forEach(id => {
        const input = document.getElementById(id);
        if (!input) return;
        const handler = () => {
            syncIntervalInputValue(input);
            if (onValueChange) onValueChange();
        };
        input.addEventListener('change', handler);
        input.addEventListener('blur', handler);
    });
}

function getIntervalBaseValue(id) {
    const input = document.getElementById(id);
    if (!input) return INTERVAL_INPUT_CONFIG[id]?.fallback ?? 0;
    return getBaseValueFromInput(input);
}

function requestDelayUpdate() {
    if (delayFetchTimeout) clearTimeout(delayFetchTimeout);
    delayFetchTimeout = setTimeout(fetchDelays, 150);
}

async function fetchDelays() {
    if (!isActive) return;
    const sendMode = document.querySelector('.schedule-mode-tile.active')?.dataset.mode || 'at_once';

    if (sendMode === 'at_once' || selectedFiles.length <= 1) {
        cachedDelays = [];
        setDelayValidationState(true, sendMode);
        renderFileListWithDelays();
        return;
    }

    const intervalMin = getIntervalBaseValue('interval-minutes');
    const intervalVariance = getIntervalBaseValue('interval-variance');
    const durationMin = getIntervalBaseValue('duration-minutes');
    const durationVariance = getIntervalBaseValue('duration-variance');

    try {
        const params = new URLSearchParams({
            file_count: selectedFiles.length,
            send_mode: sendMode,
            interval_minutes: intervalMin,
            interval_variance_seconds: intervalVariance,
            duration_minutes: durationMin,
            duration_variance_seconds: durationVariance
        });

        const res = await fetch(`${API_URL}/calculate-delays?${params}`, { method: 'POST' });
        if (res.ok) {
            const data = await res.json();
            cachedDelays = data.delays || [];
            const isValid = data.is_valid !== false;
            setDelayValidationState(isValid, sendMode);
            renderFileListWithDelays();
        }
    } catch (err) {
        console.error('Failed to fetch delays:', err);
        cachedDelays = [];
        setDelayValidationState(true, sendMode);
        renderFileListWithDelays();
    }
}

function renderFileList() {
    // Render immediately with cached
    renderFileListWithDelays();
    // Then update
    requestDelayUpdate();
    requestEmailVerificationStatusUpdate();
}

function captureFocusedFileInput(container) {
    if (!container) return null;
    const active = document.activeElement;
    if (!(active instanceof HTMLInputElement)) return null;
    if (!container.contains(active)) return null;
    if (!active.classList.contains('file-email-input') && !active.classList.contains('file-subject-input')) {
        return null;
    }

    const fileId = active.dataset.fileId;
    if (!fileId) return null;

    return {
        fileId,
        inputType: active.classList.contains('file-email-input') ? 'email' : 'subject',
        selectionStart: active.selectionStart,
        selectionEnd: active.selectionEnd,
    };
}

function restoreFocusedFileInput(container, focusState) {
    if (!container || !focusState?.fileId) return;
    const inputClass = focusState.inputType === 'subject' ? 'file-subject-input' : 'file-email-input';
    const target = Array.from(container.querySelectorAll(`input.${inputClass}`))
        .find(input => input.dataset.fileId === focusState.fileId);
    if (!(target instanceof HTMLInputElement)) return;

    target.focus();
    if (typeof focusState.selectionStart === 'number' && typeof focusState.selectionEnd === 'number') {
        const max = target.value.length;
        const nextStart = Math.min(focusState.selectionStart, max);
        const nextEnd = Math.min(focusState.selectionEnd, max);
        try {
            target.setSelectionRange(nextStart, nextEnd);
        } catch (_err) {
            // Fallback: keep caret at end so typing order stays natural.
            try {
                target.selectionStart = max;
                target.selectionEnd = max;
            } catch (_err2) {
                // Ignore browser-specific selection API limitations.
            }
        }
    }
}

function renderFileListWithDelays() {
    if (!isActive) return;
    updateFileListLabel();
    const container = document.getElementById("file-list-container");
    if (!container) return;
    const focusState = captureFocusedFileInput(container);
    if (selectedFiles.length === 0) {
        container.innerHTML = "";
        applySendButtonState();
        return;
    }

    const sendMode = document.querySelector('.schedule-mode-tile.active')?.dataset.mode || 'at_once';
    let html = '';

    html += `<table class="file-list-table">
        <thead>
            <tr>
                <th class="col-name">Plik</th>
                <th class="col-subject">Spersonalizowany tytuł</th>
                <th class="col-email">Email</th>
            </tr>
        </thead>
        <tbody>`;

    selectedFiles.forEach((f, idx) => {
        const tickIcon = f.status === 'uploaded'
            ? '<span style="color: #10b981; margin-left: 0.5rem;">✓</span>'
            : '';
        const uploadingClass = f.status === 'uploading' ? 'uploading' : '';
        const verification = getVerificationPresentation(f.email);
        const progressStyle = f.status === 'uploading' ? `--progress: ${f.progress}%` : '';
        const statusIcon = verification.iconType === 'verified'
            ? `<span class="email-status-indicator verified" title="Email zweryfikowany">${CHECK_ICON_SVG}</span>`
            : verification.iconType === 'checking'
                ? `<span class="email-status-indicator checking" title="Sprawdzanie statusu"><span class="email-status-spinner"></span></span>`
                : `<button type="button" class="email-status-btn unverified" onclick="verifyFileEmail('${f.id}')" title="Zweryfikuj email">${WARNING_ICON_SVG}</button>`;
        const uploadNote = f.status === 'error'
            ? `<div class="file-upload-note file-upload-note-error">${escapeHTML(f.errorMessage || 'Nie udało się wgrać pliku.')}</div>`
            : '';

        html += `
        <tr id="file-${f.id}" class="${uploadingClass}" style="${progressStyle}">
            <td class="col-name">
                <div class="file-name-wrapper">
                    <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16" style="flex-shrink:0;">
                        <path d="M14 14V4.5L9.5 0H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2zM9.5 3A1.5 1.5 0 0 0 11 4.5h2V14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1h5.5v2z"/>
                    </svg>
                    <span title="${escapeHTML(f.file.name)}">${escapeHTML(f.file.name)}</span>
                    <small class="text-muted">(${formatFileSize(f.file.size)})</small>
                    ${tickIcon}
                </div>
                ${uploadNote}
            </td>
            <td class="col-subject">
                <input type="text" class="file-subject-input" data-file-id="${escapeHTML(f.id)}" value="${escapeHTML(f.subject || '')}" placeholder="Temat..." oninput="updateFileSubject('${f.id}', this.value)">
            </td>
            <td class="col-email">
                <div class="email-action-wrap">
                    ${statusIcon}
                    <input type="text" inputmode="email" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" class="file-email-input ${verification.inputClass}" data-file-id="${escapeHTML(f.id)}" value="${escapeHTML(f.email || '')}" placeholder="Email..." oninput="updateFileEmail('${f.id}', this.value)">
                    <button type="button" class="btn-icon-remove" onclick="removeFile('${f.id}')" title="Usuń plik">
                        <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
                        </svg>
                    </button>
                </div>
            </td>
        </tr>`;

        if (sendMode !== 'at_once' && idx < selectedFiles.length - 1) {
            const nextIdx = idx + 1;
            const delayInfo = cachedDelays[nextIdx] || {};
            const waitSeconds = delayInfo.wait_from_previous || 0;
            const waitMin = Math.floor(waitSeconds / 60);
            const waitSec = waitSeconds % 60;
            const delayDisplay = `${waitMin}:${String(waitSec).padStart(2, '0')}`;

            html += `
            <tr class="delay-separator-row">
                <td colspan="3" class="delay-separator-cell">
                    <div class="delay-content">
                        <span class="delay-icon">⏱</span>
                        <span class="delay-label">Czekaj</span>
                        <span class="delay-time">${delayDisplay}</span>
                        <span class="delay-unit">(min:sek)</span>
                    </div>
                </td>
            </tr>`;
        }
    });

    html += `</tbody></table>`;
    container.innerHTML = html;
    applySendButtonState();
    restoreFocusedFileInput(container, focusState);
}


/* --- Inline Schedule Panel Logic --- */

function getNowRoundedToMinute() {
    const now = new Date();
    now.setSeconds(0);
    now.setMilliseconds(0);
    return now;
}

function getScheduleDayKey(date) {
    return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function syncNowPresetState() {
    const timeSection = document.getElementById('schedule-time-section');
    if (!timeSection) return;

    const nowBtn = timeSection.querySelector('.time-preset-btn[data-time="now"]');
    if (!nowBtn) return;

    const nowRounded = getNowRoundedToMinute();
    const isToday = scheduledDate.getFullYear() === nowRounded.getFullYear()
        && scheduledDate.getMonth() === nowRounded.getMonth()
        && scheduledDate.getDate() === nowRounded.getDate();

    const isNowMinute = isToday
        && scheduledDate.getHours() === nowRounded.getHours()
        && scheduledDate.getMinutes() === nowRounded.getMinutes();

    if (!isNowMinute) return;

    timeSection.querySelectorAll('.time-preset-btn').forEach(b => b.classList.remove('active'));
    nowBtn.classList.add('active');
}

function updateInlineTimeButtonStates() {
    const hourDownBtn = document.getElementById('inline-tp-hour-down');
    const minuteDownBtn = document.getElementById('inline-tp-minute-down');
    if (!hourDownBtn || !minuteDownBtn) return;

    const min = getNowRoundedToMinute();

    const base = new Date(scheduledDate);
    base.setSeconds(0);
    base.setMilliseconds(0);

    const hourCandidate = new Date(base);
    hourCandidate.setHours(hourCandidate.getHours() - 1);

    const minuteCandidate = new Date(base);
    minuteCandidate.setMinutes(minuteCandidate.getMinutes() - 1);

    hourDownBtn.disabled = hourCandidate < min;
    minuteDownBtn.disabled = minuteCandidate < min;
}

function setupInlineSchedule() {
    const applyScheduleSpacing = () => {
        const card = document.querySelector('#view-new-campaign .schedule-panel-card');
        const modeSection = document.querySelector('#view-new-campaign .schedule-mode-section');
        if (!card || !modeSection) return;

        // Keep fixed spacing across all breakpoints.
        card.style.setProperty('--schedule-gap', '0.75rem');
        modeSection.style.minHeight = '';
    };

    renderInlineCalendar();
    renderInlineTime();

    // Month Navigation
    document.getElementById('inline-dp-prev-month').addEventListener('click', () => {
        scheduledDate.setMonth(scheduledDate.getMonth() - 1);
        renderInlineCalendar();
        applyScheduleSpacing();
        updateSendButtonLabel();
        scheduleDraftPersist();
    });
    document.getElementById('inline-dp-next-month').addEventListener('click', () => {
        scheduledDate.setMonth(scheduledDate.getMonth() + 1);
        renderInlineCalendar();
        applyScheduleSpacing();
        updateSendButtonLabel();
        scheduleDraftPersist();
    });

    // Time Navigation
    document.getElementById('inline-tp-hour-up').addEventListener('click', () => adjustTime('hour', 1));
    document.getElementById('inline-tp-hour-down').addEventListener('click', () => adjustTime('hour', -1));
    document.getElementById('inline-tp-minute-up').addEventListener('click', () => adjustTime('minute', 1));
    document.getElementById('inline-tp-minute-down').addEventListener('click', () => adjustTime('minute', -1));

    document.getElementById('inline-tp-hour').addEventListener('change', (e) => setTimeInput('hour', e.target.value));
    document.getElementById('inline-tp-minute').addEventListener('change', (e) => setTimeInput('minute', e.target.value));

    // Time Presets
    document.querySelectorAll('.time-preset-btn').forEach(btn => {
        btn.onclick = () => selectTimePreset(btn);
    });

    renderInlineCalendar();
    renderInlineTime();

    // Default to Now - find button with data-time="now"
    const nowBtn = document.querySelector('.time-preset-btn[data-time="now"]');
    if (nowBtn) selectTimePreset(nowBtn);

    // Send Mode Tiles
    const tiles = document.querySelectorAll('.schedule-mode-tile');
    const scrollModeFieldsIntoView = (mode) => {
        if (mode !== 'interval' && mode !== 'duration') return;

        const container = document.querySelector('#view-new-campaign .schedule-panel-content');
        const target = document.getElementById(mode === 'interval' ? 'interval-fields' : 'duration-fields');
        if (!container || !target || target.classList.contains('hidden')) return;

        const reveal = () => {
            const scrollable = getComputedStyle(container).overflowY !== 'visible'
                && container.scrollHeight > container.clientHeight + 2;

            if (!scrollable) {
                target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                return;
            }

            const containerRect = container.getBoundingClientRect();
            const targetRect = target.getBoundingClientRect();
            const padding = 12;

            const targetTop = targetRect.top - containerRect.top + container.scrollTop;
            const targetBottom = targetRect.bottom - containerRect.top + container.scrollTop;
            const viewTop = container.scrollTop + padding;
            const viewBottom = container.scrollTop + container.clientHeight - padding;

            if (targetBottom > viewBottom) {
                container.scrollTo({
                    top: targetBottom - container.clientHeight + padding,
                    behavior: 'smooth'
                });
            } else if (targetTop < viewTop) {
                container.scrollTo({
                    top: Math.max(0, targetTop - padding),
                    behavior: 'smooth'
                });
            }
        };

        requestAnimationFrame(() => requestAnimationFrame(reveal));
    };

    tiles.forEach(t => {
        t.addEventListener('click', () => {
            const mode = t.dataset.mode;
            setSendMode(mode);
            scrollModeFieldsIntoView(mode);
            scheduleDraftPersist();
        });
    });

    const handleIntervalConfigChange = () => {
        renderFileList();
        scheduleDraftPersist();
    };
    setupIntervalUnitSelects(handleIntervalConfigChange);
    setupIntervalInputs(handleIntervalConfigChange);

    applyScheduleSpacing();
    window.addEventListener('resize', applyScheduleSpacing);
    updateSendButtonLabel();
}

function adjustTime(unit, delta) {
    const min = getNowRoundedToMinute();
    const candidate = new Date(scheduledDate);
    candidate.setSeconds(0);
    candidate.setMilliseconds(0);
    if (unit === 'hour') candidate.setHours(candidate.getHours() + delta);
    else candidate.setMinutes(candidate.getMinutes() + delta);
    candidate.setSeconds(0);
    candidate.setMilliseconds(0);

    if (delta < 0 && candidate < min) {
        updateSendButtonLabel();
        return;
    }

    const timeSection = document.getElementById('schedule-time-section');
    timeSection?.querySelectorAll('.time-preset-btn').forEach(b => b.classList.remove('active'));
    const beforeDayKey = getScheduleDayKey(scheduledDate);
    if (unit === 'hour') {
        scheduledDate.setHours(scheduledDate.getHours() + delta);
    } else {
        scheduledDate.setMinutes(scheduledDate.getMinutes() + delta);
    }
    scheduledDate.setSeconds(0);
    scheduledDate.setMilliseconds(0);
    if (getScheduleDayKey(scheduledDate) !== beforeDayKey) {
        renderInlineCalendar();
    }
    renderInlineTime();
    updateSendButtonLabel();
    scheduleDraftPersist();
}

function setTimeInput(unit, val) {
    const timeSection = document.getElementById('schedule-time-section');
    timeSection?.querySelectorAll('.time-preset-btn').forEach(b => b.classList.remove('active'));
    let v = parseInt(val);
    if (isNaN(v)) return;
    const beforeDayKey = getScheduleDayKey(scheduledDate);
    if (unit === 'hour') {
        v = Math.max(0, Math.min(23, v));
        scheduledDate.setHours(v);
    } else {
        v = Math.max(0, Math.min(59, v));
        scheduledDate.setMinutes(v);
    }
    scheduledDate.setSeconds(0);
    scheduledDate.setMilliseconds(0);
    if (getScheduleDayKey(scheduledDate) !== beforeDayKey) {
        renderInlineCalendar();
    }
    renderInlineTime();
    updateSendButtonLabel();
    scheduleDraftPersist();
}

function selectTimePreset(btn) {
    if (!btn) return;
    const timeSection = document.getElementById('schedule-time-section');
    timeSection?.querySelectorAll('.time-preset-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');

    const mode = btn.dataset.time;
    if (mode === 'now') {
        scheduledDate = new Date();
    } else {
        const [h, m] = mode.split(':').map(Number);
        // Use current scheduled date but set time
        scheduledDate.setHours(h, m, 0, 0);

        // If the selected time has passed for today, maybe user means tomorrow? 
        // Current behavior: just set time on selected day. User can change date in calendar.
    }
    scheduledDate.setSeconds(0);
    scheduledDate.setMilliseconds(0);

    renderInlineCalendar();
    renderInlineTime();
    updateSendButtonLabel();
    scheduleDraftPersist();
}

function renderInlineTime() {
    const h = String(scheduledDate.getHours()).padStart(2, '0');
    const m = String(scheduledDate.getMinutes()).padStart(2, '0');
    document.getElementById('inline-tp-hour').value = h;
    document.getElementById('inline-tp-minute').value = m;
}

function renderInlineCalendar() {
    const grid = document.getElementById('inline-dp-days-grid');
    const title = document.getElementById('inline-dp-month-year');

    // Polish month names
    const monthNames = ["Styczeń", "Luty", "Marzec", "Kwiecień", "Maj", "Czerwiec", "Lipiec", "Sierpień", "Wrzesień", "Październik", "Listopad", "Grudzień"];

    title.innerText = `${monthNames[scheduledDate.getMonth()]} ${scheduledDate.getFullYear()}`;
    grid.innerHTML = "";

    const year = scheduledDate.getFullYear();
    const month = scheduledDate.getMonth();

    const firstDay = new Date(year, month, 1).getDay(); // 0=Sun
    // Shift so Mon=0, Sun=6
    const startOffset = (firstDay === 0 ? 6 : firstDay - 1);
    const daysInMonth = new Date(year, month + 1, 0).getDate();

    // Empty cells
    for (let i = 0; i < startOffset; i++) {
        const d = document.createElement('div');
        d.className = 'datepicker-day empty';
        grid.appendChild(d);
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    for (let i = 1; i <= daysInMonth; i++) {
        const d = document.createElement('div');
        d.className = 'datepicker-day';
        d.innerText = i;

        const current = new Date(year, month, i);
        const isPast = current < today;
        if (current.getTime() === new Date(scheduledDate.getFullYear(), scheduledDate.getMonth(), scheduledDate.getDate()).getTime()) {
            d.classList.add('selected');
        }

        // Mark today
        if (current.getTime() === today.getTime()) {
            d.classList.add('today');
        }

        if (isPast) {
            d.classList.add('disabled');
        } else {
            d.onclick = () => {
                scheduledDate.setFullYear(year);
                scheduledDate.setMonth(month);
                scheduledDate.setDate(i);

                // If selected date is NOT today, uncheck "Now"
                const now = new Date();
                const isToday = scheduledDate.getDate() === now.getDate() &&
                    scheduledDate.getMonth() === now.getMonth() &&
                    scheduledDate.getFullYear() === now.getFullYear();

                if (!isToday) {
                    document.getElementById('schedule-time-section')
                        ?.querySelector('.time-preset-btn[data-time="now"]')
                        ?.classList.remove('active');
                }

                renderInlineCalendar();
                updateSendButtonLabel();
                scheduleDraftPersist();
            };
        }
        grid.appendChild(d);
    }
}

function isNowPresetActive() {
    const timeSection = document.getElementById('schedule-time-section');
    return timeSection?.querySelector('.time-preset-btn[data-time="now"]')?.classList.contains('active') ?? false;
}

function validateScheduleDateTime() {
    const dateSection = document.getElementById('schedule-date-section');
    const timePicker = document.querySelector('#schedule-time-section .inline-timepicker');

    if (!dateSection || !timePicker) return true;

    const now = new Date();
    const nowRounded = getNowRoundedToMinute();
    const nowPresetActive = isNowPresetActive();

    let dateInvalid = false;
    let timeInvalid = false;

    if (!nowPresetActive) {
        const selectedDay = new Date(
            scheduledDate.getFullYear(),
            scheduledDate.getMonth(),
            scheduledDate.getDate()
        );
        const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

        if (selectedDay < today) {
            dateInvalid = true;
        } else if (selectedDay.getTime() === today.getTime() && scheduledDate < nowRounded) {
            timeInvalid = true;
        }
    }

    dateSection.classList.toggle('invalid', dateInvalid);
    timePicker.classList.toggle('invalid', timeInvalid);

    return !(dateInvalid || timeInvalid);
}

function isValidEmail(value) {
    if (!value) return false;
    const trimmed = String(value).trim();
    if (!trimmed) return false;
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
}

function areFileEmailsValid() {
    return selectedFiles.every(file => isValidEmail(file.email));
}

function areFileEmailsVerified() {
    return selectedFiles.every(file => getEmailVerificationState(file.email) === 'verified');
}

function areFileSubjectsValid() {
    return selectedFiles.every(file => normalizeSpaces(file.subject).length > 0);
}

function applySendButtonState() {
    const btn = document.getElementById('btn-send-campaign');
    if (!btn) return true;

    const subject = normalizeSpaces(getSubjectInput()?.value || '');
    const ccValid = areCCEmailsValid();
    const ccVerified = areCCEmailsVerified();
    const scheduleValid = validateScheduleDateTime();
    const emailsValid = areFileEmailsValid();
    const emailsVerified = areFileEmailsVerified();
    const subjectsValid = areFileSubjectsValid();
    const uploadsReady = selectedFiles.length > 0 && selectedFiles.every(f => f.status === 'uploaded');
    const isValid = scheduleValid
        && delayValidationState.isValid
        && Boolean(subject)
        && ccValid
        && ccVerified
        && emailsValid
        && emailsVerified
        && subjectsValid
        && uploadsReady;

    btn.disabled = !isValid;
    btn.setAttribute('aria-disabled', String(!isValid));

    return isValid;
}

function updateSendButtonLabel() {
    const btn = document.getElementById('btn-send-campaign');
    if (!btn) return;
    const now = new Date();
    // Allow small margin (e.g. 1 min) to treat as "now" if close
    if (scheduledDate <= new Date(now.getTime() + 60000)) {
        btn.innerHTML = 'Wyślij teraz';
        btn.classList.remove('btn-scheduled');
    } else {
        btn.innerHTML = 'Zaplanuj wysyłkę';
        btn.classList.add('btn-scheduled');
    }

    syncNowPresetState();
    updateInlineTimeButtonStates();
    applySendButtonState();
}


/* --- Submit Logic --- */

async function submitCampaign() {
    const subject = normalizeSpaces(getSubjectInput()?.value || '');
    commitCCEmailInput({ force: true });
    const ccEmails = getSerializedCCEmails();
    const body = getEditorHtml();

    if (!subject || getEditorText().length === 0) {
        showToast("Uzupełnij temat i treść.", "warning");
        return;
    }

    if (selectedFiles.length === 0) {
        showToast("Dodaj przynajmniej jeden plik.", "warning");
        return;
    }

    if (!areCCEmailsValid()) {
        showToast("Popraw adresy w polu DW.", "warning");
        return;
    }

    if (!areCCEmailsVerified()) {
        showToast("Wszystkie adresy DW muszą być zweryfikowane.", "warning");
        return;
    }

    if (!areFileEmailsVerified()) {
        showToast("Wszystkie adresy muszą być zweryfikowane przed wysyłką.", "warning");
        return;
    }

    if (!areFileSubjectsValid()) {
        showToast("Każdy odbiorca musi mieć temat wiadomości.", "warning");
        return;
    }

    const formData = new FormData();
    formData.append("subject", subject);
    formData.append("cc_emails", ccEmails);
    formData.append("body", body);

    // Schedule
    // Check if "now"
    const now = new Date();
    if (scheduledDate > new Date(now.getTime() + 60000)) {
        formData.append("scheduled_for", scheduledDate.toISOString());
    }

    // Send Mode
    const sendMode = document.querySelector('.schedule-mode-tile.active')?.dataset.mode || 'at_once';
    formData.append("send_mode", sendMode);

    if (sendMode === 'interval') {
        const min = getIntervalBaseValue('interval-minutes');
        const vari = getIntervalBaseValue('interval-variance');
        formData.append("interval_minutes", min);
        formData.append("interval_variance_seconds", vari);
    } else if (sendMode === 'duration') {
        const min = getIntervalBaseValue('duration-minutes');
        const vari = getIntervalBaseValue('duration-variance');
        formData.append("duration_minutes", min);
        formData.append("duration_variance_minutes", vari);
    }

    const notUploaded = selectedFiles.filter(f => !f.uploadId);
    if (notUploaded.length) {
        showToast("Poczekaj, aż pliki się wgrają.", "warning");
        return;
    }

    const fileEmails = {};
    const fileSubjects = {};
    const fileDelays = {};
    const preuploadedFiles = [];

    selectedFiles.forEach((f, idx) => {
        fileEmails[f.file.name] = f.email;
        fileSubjects[f.file.name] = normalizeSpaces(f.subject || '');

        // WYSIWYG Scheduling
        if (cachedDelays[idx]) {
            fileDelays[f.file.name] = cachedDelays[idx].delay_seconds;
        }

        const preFile = {
            upload_id: f.uploadId,
            filename: f.file.name,
            email: f.email,
            subject: normalizeSpaces(f.subject || '')
        };
        if (cachedDelays[idx]) {
            preFile.delay_seconds = cachedDelays[idx].delay_seconds;
        }
        preuploadedFiles.push(preFile);
    });

    formData.append("file_emails", JSON.stringify(fileEmails));
    formData.append("file_subjects", JSON.stringify(fileSubjects));
    formData.append("file_delays", JSON.stringify(fileDelays));
    formData.append("preuploaded_files", JSON.stringify(preuploadedFiles));

    try {
        const res = await fetch(`${API_URL}/batches`, {
            method: "POST",
            body: formData
        });

        if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.detail || "Server error");
        }

        const data = await res.json();

        removeCampaignDraft();
        showToast("Zadanie zostało utworzone.", "success");
        window.dispatchEvent(new CustomEvent('notifications:refresh', {
            detail: { reason: 'campaign_created', campaignId: data.campaign_id }
        }));

        // Redirect
        navigateTo(`campaign_details.html?id=${data.campaign_id}`);

    } catch (err) {
        console.error(err);
        showToast("Błąd: " + err.message, "error");
    }
}


/* --- Preset Logic --- */

function setupPresets() {
    modal = document.getElementById("preset-modal");
    presetList = document.getElementById("preset-list");
    saveModal = document.getElementById("save-modal");

    const closeModal = document.querySelector(".close-modal");
    if (closeModal) closeModal.onclick = () => modal.classList.add("hidden");

    const closeSaveModal = document.querySelector(".close-save-modal");
    if (closeSaveModal) closeSaveModal.onclick = () => saveModal.classList.add("hidden");

    addGlobalListener(window, 'click', (e) => {
        if (e.target == modal) modal.classList.add("hidden");
        if (e.target == saveModal) saveModal.classList.add("hidden");
    });

    document.getElementById("btn-load-preset").onclick = openPresetModal;
    document.getElementById("btn-save-preset").onclick = openSaveModal;
    const insertSignatureBtn = document.getElementById("btn-insert-signature");
    if (insertSignatureBtn) insertSignatureBtn.onclick = insertCompanySignature;
    document.getElementById("btn-confirm-save").onclick = savePreset;
}

async function loadPresets() {
    try {
        const res = await fetch(`${API_URL}/presets`);
        const presets = await res.json();
        currentPresets = presets;

        if (presets.length === 0) {
            presetList.innerHTML = "<p>Brak zapisanych szablonów.</p>";
            return;
        }

        presetList.innerHTML = presets.map(p => `
            <div class="list-group-item">
                <div onclick="selectPreset(${p.id})" style="flex:1; cursor:pointer;">
                    <strong>${escapeHTML(p.name)}</strong><br/>
                    <small>${escapeHTML(p.subject)}</small>
                </div>
                <button onclick="deletePreset(${p.id})" style="background:none;border:none;cursor:pointer;">🗑</button>
            </div>
        `).join("");

    } catch (err) {
        console.error(err);
    }
}

function openPresetModal() {
    modal.classList.remove("hidden");
    loadPresets();
}

function openSaveModal() {
    saveModal.classList.remove("hidden");
    document.getElementById("preset-name-input").value = "";
}

window.selectPreset = (id) => {
    const p = currentPresets.find(x => x.id === id);
    if (p) {
        document.querySelector('input[name="subject"]').value = p.subject;
        setSerializedCCEmails(p.cc_emails || '');
        refreshFileSubjects(true);
        renderFileList();
        setEditorHtml(p.body);
        scheduleDraftPersist();
        modal.classList.add("hidden");
    }
}

window.deletePreset = (id) => {
    showConfirmation("Usuwanie", "Czy usunąć ten szablon?", async () => {
        try {
            await fetch(`${API_URL}/presets/${id}`, { method: 'DELETE' });
            loadPresets();
        } catch (e) { console.error(e); }
    });
}

async function savePreset() {
    const name = document.getElementById("preset-name-input").value;
    if (!name) { showToast("Podaj nazwę", "warning"); return; }

    commitCCEmailInput({ force: true });
    if (!areCCEmailsValid()) {
        showToast("Popraw adresy w polu DW przed zapisem.", "warning");
        return;
    }

    const subject = document.querySelector('input[name="subject"]').value;
    const body = getEditorHtml();
    const cc = getSerializedCCEmails();

    try {
        const res = await fetch(`${API_URL}/presets`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, subject, body, cc_emails: cc })
        });
        if (res.ok) {
            showToast("Zapisano", "success");
            saveModal.classList.add("hidden");
        }
    } catch (e) {
        console.error(e);
    }
}
