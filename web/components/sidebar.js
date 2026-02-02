export class AppSidebar extends HTMLElement {
    constructor() {
        super();
    }

    connectedCallback() {
        this.style.display = 'contents';
        const activePage = this.getAttribute('active') || 'dashboard';

        this.innerHTML = `
            <aside class="sidebar">
                <div class="logo">
                    <img src="logo.png" alt="Logo" style="height: 48px; width: auto;">
                    Mail Sender
                </div>

                <nav>
                    <a href="new_campaign.html" class="nav-item ${activePage === 'newCampaign' ? 'active' : ''}">
                        + Nowa wiadomość
                    </a>
                    <a href="scheduled.html" class="nav-item ${activePage === 'scheduled' ? 'active' : ''}">
                        Zaplanowane wiadomości
                        <span id="scheduled-count-badge" class="nav-badge hidden"></span>
                    </a>
                    <a href="index.html" class="nav-item ${activePage === 'dashboard' ? 'active' : ''}">
                        Historia wiadomości
                    </a>
                </nav>

                <div id="saved-time-container"
                    style="margin-top: auto; color: var(--success); font-weight: 600; font-size: 0.9rem;">
                    Zaoszczędzono <span id="saved-time-value">0 s</span>
                </div>
            </aside>
        `;

        // Setup simple logic if needed, like fetching saved time
        // But for simplicity, we can just render the structure
        // The main JS will handle data fetching
    }
}

customElements.define('app-sidebar', AppSidebar);
