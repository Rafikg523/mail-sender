const ROUTES = [
    {
        paths: ['/', '/index.html'],
        key: 'dashboard',
        nav: 'dashboard',
        module: './dashboard.js',
        requiresQuill: false
    },
    {
        paths: ['/new_campaign.html'],
        key: 'newCampaign',
        nav: 'newCampaign',
        module: './new_campaign.js?v=202607071200',
        requiresQuill: false
    },
    {
        paths: ['/campaign_details.html'],
        key: 'campaignDetails',
        nav: 'dashboard',
        module: './campaign_details.js',
        requiresQuill: false
    },
    {
        paths: ['/verified_emails.html'],
        key: 'verifiedEmails',
        nav: 'verifiedEmails',
        module: './verified_emails.js',
        requiresQuill: false
    },
    {
        paths: ['/scheduled_details.html'],
        key: 'scheduledDetails',
        nav: 'dashboard',
        module: './scheduled_details.js',
        requiresQuill: true
    }
];

const routeByPath = new Map();
ROUTES.forEach(route => {
    route.paths.forEach(path => {
        routeByPath.set(path, route);
    });
});

const QUILL_CSS = 'https://cdn.quilljs.com/1.3.6/quill.snow.css';
const QUILL_JS = 'https://cdn.quilljs.com/1.3.6/quill.js';
let quillPromise = null;
let activeDestroy = null;
let navToken = 0;

function matchRoute(pathname) {
    return routeByPath.get(pathname) || null;
}

function setSidebarActive(navKey) {
    const items = document.querySelectorAll('.sidebar .nav-item');
    if (!items.length) return;

    items.forEach(item => {
        const key = item.dataset.nav || null;
        if (!navKey) {
            item.classList.remove('active');
            return;
        }
        item.classList.toggle('active', key === navKey);
    });
}

function ensureQuillAssets() {
    if (window.Quill) return Promise.resolve();
    if (quillPromise) return quillPromise;

    if (!document.querySelector(`link[href="${QUILL_CSS}"]`)) {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = QUILL_CSS;
        link.dataset.quill = 'true';
        document.head.appendChild(link);
    }

    quillPromise = new Promise((resolve, reject) => {
        if (window.Quill) {
            resolve();
            return;
        }

        let script = document.querySelector(`script[src="${QUILL_JS}"]`);
        if (script) {
            script.addEventListener('load', () => resolve(), { once: true });
            script.addEventListener('error', () => reject(new Error('Failed to load Quill')), { once: true });
            return;
        }

        script = document.createElement('script');
        script.src = QUILL_JS;
        script.async = true;
        script.dataset.quill = 'true';
        script.onload = () => resolve();
        script.onerror = () => reject(new Error('Failed to load Quill'));
        document.head.appendChild(script);
    });

    return quillPromise;
}

async function mountRoute(route, url, { fetchHtml } = {}) {
    const token = ++navToken;

    if (activeDestroy) {
        try {
            activeDestroy();
        } catch (err) {
            console.error('View cleanup failed', err);
        }
        activeDestroy = null;
    }

    if (route.requiresQuill) {
        await ensureQuillAssets();
        if (token !== navToken) return;
    }

    if (fetchHtml) {
        const res = await fetch(url.pathname, {
            cache: 'no-store',
            headers: { 'X-Requested-With': 'spa' }
        });
        if (!res.ok) {
            window.location.href = url.href;
            return;
        }

        const html = await res.text();
        if (token !== navToken) return;

        const doc = new DOMParser().parseFromString(html, 'text/html');
        const newMain = doc.querySelector('main.main-content');
        const currentMain = document.querySelector('main.main-content');
        if (!newMain || !currentMain) {
            window.location.href = url.href;
            return;
        }

        currentMain.innerHTML = newMain.innerHTML;
        if (doc.title) {
            document.title = doc.title;
        }
    }

    setSidebarActive(route.nav);
    window.scrollTo(0, 0);

    const module = await import(route.module);
    if (token !== navToken) return;

    if (module?.init) {
        await module.init();
    }
    activeDestroy = module?.destroy || null;
}

async function navigateToUrl(url, { replace } = {}) {
    const route = matchRoute(url.pathname);
    if (!route) {
        window.location.href = url.href;
        return;
    }

    const urlString = `${url.pathname}${url.search}${url.hash}`;
    if (replace) {
        history.replaceState({}, '', urlString);
    } else {
        history.pushState({}, '', urlString);
    }

    await mountRoute(route, url, { fetchHtml: true });
}

function shouldHandleLink(event, link) {
    if (event.defaultPrevented) return false;
    if (event.button !== 0) return false;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
    if (!link || !link.getAttribute) return false;
    if (link.target && link.target !== '_self') return false;
    if (link.hasAttribute('download')) return false;

    const href = link.getAttribute('href');
    if (!href || href.startsWith('#')) return false;
    if (href.startsWith('mailto:') || href.startsWith('tel:')) return false;

    const url = new URL(link.href, window.location.origin);
    if (url.origin !== window.location.origin) return false;

    return Boolean(matchRoute(url.pathname));
}

window.appNavigate = (href, options = {}) => {
    if (!href) return;
    const url = href instanceof URL
        ? href
        : new URL(href, window.location.origin);
    navigateToUrl(url, options).catch(err => {
        console.error('Navigation failed', err);
        window.location.href = url.href;
    });
};

window.addEventListener('popstate', () => {
    const url = new URL(window.location.href);
    const route = matchRoute(url.pathname);
    if (!route) return;
    mountRoute(route, url, { fetchHtml: true }).catch(err => {
        console.error('Navigation failed', err);
        window.location.href = url.href;
    });
});

document.addEventListener('click', (event) => {
    const link = event.target.closest('a[href]');
    if (!link) return;
    if (!shouldHandleLink(event, link)) return;

    event.preventDefault();
    const url = new URL(link.href, window.location.origin);
    navigateToUrl(url).catch(err => {
        console.error('Navigation failed', err);
        window.location.href = url.href;
    });
});

document.addEventListener('DOMContentLoaded', () => {
    const url = new URL(window.location.href);
    const route = matchRoute(url.pathname);
    if (!route) return;
    mountRoute(route, url, { fetchHtml: false }).catch(err => {
        console.error('Initial load failed', err);
    });
});
