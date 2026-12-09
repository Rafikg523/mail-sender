export const API_URL = '/api';

if (typeof window !== 'undefined' && !window.__mailSenderFetchPatched) {
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async function (input, init) {
        const response = await nativeFetch(input, init);
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        const onLogin = /login\.html$/.test(window.location.pathname);
        if (response.status === 401 && !onLogin && !url.includes('/api/login')) {
            window.location.href = 'login.html';
        }
        return response;
    };
    window.__mailSenderFetchPatched = true;
}

// Toast Logic
export function showToast(message, type = 'info') {
    let container = document.querySelector('.toast-container');
    if (!container) {
        container = document.createElement('div');
        container.className = 'toast-container';
        document.body.appendChild(container);
    }

    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.innerText = message;
    container.appendChild(toast);

    setTimeout(() => {
        toast.classList.add('fade-out');
        toast.addEventListener('animationend', () => toast.remove());
    }, 3000);
}

// Escape HTML
export function escapeHTML(str) {
    if (!str) return "";
    return String(str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
}

// Confirmation Modal Function
export function showConfirmation(title, message, onConfirm, options = {}) {
    const allowHtml = options?.allowHtml === true;
    const modalIds = ['confirmation-modal'];
    // We need to ensure the modal exists in the DOM. 
    // Since we are moving to multi-page, we might need to inject it or assume it's in the layout.
    // Ideally, we can inject it if missing.

    let modal = document.getElementById("confirmation-modal");
    if (!modal) {
        // Create modal if it doesn't exist
        const modalHtml = `
            <div id="confirmation-modal" class="modal hidden">
                <div class="modal-content" style="max-width: 400px; text-align: center;">
                <h2 id="confirmation-title" style="margin-bottom: 1rem;">Potwierdzenie</h2>
                <p id="confirmation-message" style="margin-bottom: 2rem; color: var(--text-muted);">Czy na pewno?</p>
                <div class="flex" style="justify-content: center; gap: 1rem;">
                    <button id="btn-confirm-cancel" class="btn btn-outline">Anuluj</button>
                    <button id="btn-confirm-ok" class="btn warning">Zatwierdź</button>
                </div>
                </div>
            </div>
        `;
        document.body.insertAdjacentHTML('beforeend', modalHtml);
        modal = document.getElementById("confirmation-modal");

        // Close on click outside
        window.onclick = (e) => {
            if (e.target == modal) modal.classList.add("hidden");
        }
    }

    const titleEl = document.getElementById("confirmation-title");
    const msgEl = document.getElementById("confirmation-message");
    const btnOk = document.getElementById("btn-confirm-ok");
    const btnCancel = document.getElementById("btn-confirm-cancel");

    titleEl.innerText = title;
    if (allowHtml) {
        msgEl.innerHTML = message;
    } else {
        msgEl.innerText = message;
    }
    modal.classList.remove("hidden");

    // Clean listeners by cloning
    const newBtnOk = btnOk.cloneNode(true);
    btnOk.parentNode.replaceChild(newBtnOk, btnOk);

    const newBtnCancel = btnCancel.cloneNode(true);
    btnCancel.parentNode.replaceChild(newBtnCancel, btnCancel);

    newBtnOk.onclick = () => {
        modal.classList.add("hidden");
        onConfirm();
    };

    newBtnCancel.onclick = () => {
        modal.classList.add("hidden");
    };
};
