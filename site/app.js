(() => {
  "use strict";

  /* 0. Campaign Attribution (first-party, session-only; no cookies, no third-party tags)
   *
   * On every page load, read UTM parameters and ad click IDs from the URL and keep
   * them in sessionStorage for this browser tab session:
   *   - first touch: recorded once, on the first page of the session (landing page
   *     path + initial referrer are always recorded, even for untagged visits)
   *   - last touch: updated on every new tagged page load
   * Internal links to /#trial are rewritten to carry the attribution query string,
   * and the trial form reads the stored values again when it builds its payload,
   * so attribution survives the jump from /switch-from-* pages to the homepage form.
   */
  const ATTR_STORE_KEY = "woodstack_attribution_v1";
  const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"];
  const CLICK_ID_KEYS = ["gclid", "rdt_cid", "twclid", "fbclid", "li_fat_id"];
  const ATTR_KEYS = UTM_KEYS.concat(CLICK_ID_KEYS);
  const ATTR_VALUE_MAX = 500;

  function cleanAttrValue(value) {
    if (typeof value !== "string") return "";
    return value.replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, ATTR_VALUE_MAX);
  }

  function readAttrParams(search) {
    const out = {};
    let params;
    try { params = new URLSearchParams(search || ""); } catch (_) { return out; }
    ATTR_KEYS.forEach((key) => {
      const v = cleanAttrValue(params.get(key) || "");
      if (v) out[key] = v;
    });
    return out;
  }

  function pickKeys(obj, keys) {
    const out = {};
    if (!obj || typeof obj !== "object") return out;
    keys.forEach((key) => {
      const v = cleanAttrValue(obj[key]);
      if (v) out[key] = v;
    });
    return out;
  }

  let memoryAttribution = null; // fallback when sessionStorage is unavailable

  function loadAttribution() {
    try {
      const raw = sessionStorage.getItem(ATTR_STORE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") return parsed;
      }
    } catch (_) {}
    return memoryAttribution;
  }

  function saveAttribution(data) {
    memoryAttribution = data;
    try { sessionStorage.setItem(ATTR_STORE_KEY, JSON.stringify(data)); } catch (_) {}
  }

  function captureAttribution() {
    const fromUrl = readAttrParams(window.location.search);
    const tagged = Object.keys(fromUrl).length > 0;
    const now = new Date().toISOString();
    const path = window.location.pathname || "/";
    let store = loadAttribution();
    if (!store || typeof store !== "object" || !store.first || typeof store.first !== "object") {
      store = {
        first: Object.assign({}, fromUrl, {
          landingPage: path,
          referrer: cleanAttrValue(document.referrer || "").slice(0, 2000),
          capturedAt: now,
        }),
        last: null,
      };
      if (tagged) store.last = Object.assign({}, fromUrl, { landingPage: path, capturedAt: now });
    } else if (tagged) {
      store.last = Object.assign({}, fromUrl, { landingPage: path, capturedAt: now });
    }
    saveAttribution(store);
    return store;
  }

  /* Attribution to report: URL params on the current page win, then last touch, then first touch. */
  function getAttribution() {
    const store = loadAttribution() || {};
    const first = store.first && typeof store.first === "object" ? store.first : {};
    const last = store.last && typeof store.last === "object" ? store.last : null;
    const current = readAttrParams(window.location.search);
    const effective = Object.keys(current).length ? current : pickKeys(last || first, ATTR_KEYS);
    return {
      utm: {
        first: pickKeys(first, UTM_KEYS),
        last: pickKeys(last || first, UTM_KEYS),
      },
      clickIds: {
        first: pickKeys(first, CLICK_ID_KEYS),
        last: pickKeys(last || first, CLICK_ID_KEYS),
      },
      effective,
      landingPage: typeof first.landingPage === "string" ? first.landingPage : (window.location.pathname || "/"),
      initialReferrer: typeof first.referrer === "string" ? first.referrer : "",
    };
  }

  function attributionQuery(values) {
    const params = new URLSearchParams();
    ATTR_KEYS.forEach((key) => { if (values[key]) params.set(key, values[key]); });
    return params.toString();
  }

  /* pageUrl keeps its existing meaning, but gains the stored attribution params
   * when the current URL no longer has them, so servers that only store pageUrl
   * still record the campaign. */
  function attributedPageUrl(values) {
    const href = window.location.href;
    try {
      const url = new URL(href);
      let changed = false;
      ATTR_KEYS.forEach((key) => {
        if (values[key] && !url.searchParams.get(key)) {
          url.searchParams.set(key, values[key]);
          changed = true;
        }
      });
      return changed ? url.toString() : href;
    } catch (_) {
      return href;
    }
  }

  function preserveAttributionOnTrialLinks() {
    const values = getAttribution().effective;
    const qs = attributionQuery(values);
    if (!qs) return;
    document.querySelectorAll("a[href]").forEach((a) => {
      let url;
      try { url = new URL(a.getAttribute("href"), window.location.href); } catch (_) { return; }
      if (url.origin !== window.location.origin) return;
      const path = url.pathname.replace(/\/index\.html$/, "/");
      if (path !== "/" || url.hash !== "#trial") return;
      let changed = false;
      ATTR_KEYS.forEach((key) => {
        if (values[key] && !url.searchParams.get(key)) {
          url.searchParams.set(key, values[key]);
          changed = true;
        }
      });
      if (changed) a.setAttribute("href", "/" + url.search + "#trial");
    });
  }

  captureAttribution();
  preserveAttributionOnTrialLinks();

  /* 1. Theme Toggle */
  const root = document.documentElement;
  const themeToggle = document.getElementById("themeToggle");

  const applyTheme = (theme) => {
    const isDark = theme === "dark";
    root.setAttribute("data-theme", isDark ? "dark" : "light");
    root.classList.toggle("dark", isDark);
    if (themeToggle) themeToggle.setAttribute("aria-pressed", String(isDark));
    try { localStorage.setItem("woodstack-theme", isDark ? "dark" : "light"); } catch (_) {}
  };

  try {
    const saved = localStorage.getItem("woodstack-theme");
    if (saved === "dark" || saved === "light") applyTheme(saved);
  } catch (_) {}

  if (themeToggle) {
    themeToggle.addEventListener("click", () => {
      applyTheme(root.getAttribute("data-theme") === "dark" ? "light" : "dark");
    });
  }

  /* 2. Mobile Nav Drawer */
  const mobileMenuBtn = document.getElementById("mobileMenuBtn");
  const mobileDrawer = document.getElementById("mobileDrawer");
  if (mobileMenuBtn && mobileDrawer) {
    mobileMenuBtn.addEventListener("click", () => {
      const open = mobileDrawer.classList.toggle("open");
      mobileMenuBtn.setAttribute("aria-expanded", String(open));
    });
    mobileDrawer.querySelectorAll("a").forEach((link) => {
      link.addEventListener("click", () => {
        mobileDrawer.classList.remove("open");
        mobileMenuBtn.setAttribute("aria-expanded", "false");
      });
    });
  }

  /* 3. Hero Real-Screenshot Showcase Tabs */
  const tabBtns = document.querySelectorAll(".showcase-tab");
  const panels = document.querySelectorAll(".showcase-panel");
  tabBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.getAttribute("data-tab");
      tabBtns.forEach((b) => {
        const active = b === btn;
        b.classList.toggle("active", active);
        b.setAttribute("aria-selected", String(active));
      });
      panels.forEach((p) => {
        p.classList.toggle("active", p.id === "panel-" + target);
      });
    });
  });

  /* 4. Lightbox Zoom for Real Product Screenshots */
  const lightbox = document.getElementById("lightbox");
  const lightboxImg = document.getElementById("lightboxImg");
  const lightboxTitle = document.getElementById("lightboxTitle");
  const lightboxClose = document.getElementById("lightboxClose");

  function openLightbox(src, title) {
    if (!lightbox || !lightboxImg) return;
    lightboxImg.src = src;
    if (lightboxTitle) lightboxTitle.textContent = title || "Woodstack Product View";
    lightbox.classList.add("open");
  }

  function closeLightbox() {
    if (!lightbox) return;
    lightbox.classList.remove("open");
  }

  document.addEventListener("click", (e) => {
    const target = e.target.closest(".js-zoomable");
    if (target) {
      const src = target.getAttribute("data-zoom-src");
      const title = target.getAttribute("data-zoom-title");
      if (src) openLightbox(src, title);
    }
  });

  if (lightboxClose) lightboxClose.addEventListener("click", closeLightbox);
  if (lightbox) {
    lightbox.addEventListener("click", (e) => {
      if (e.target === lightbox) closeLightbox();
    });
  }
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeLightbox();
  });

  /* 5. Feature Walkthrough Switcher (with Real Screenshots) */
  const featureData = {
    kanban: {
      badge: "01 · KANBAN BOARDS",
      title: "Fast, tactile Kanban boards built for daily momentum",
      lead: "Organize work across color-coded columns with checklists, threaded replies, attachments, and instant filtering — synced across every team member in real time.",
      bullets: [
        "Lists, cards, color-coded labels, and card covers",
        "Checklists with automatic completion rollups",
        "Threaded comments & file attachments per card",
        "Switch to Calendar, Timeline, Gantt, or Table in one click",
      ],
      webp: "/assets/screens/real-kanban.webp",
      png: "/assets/screens/real-kanban.png",
      alt: "Real Woodstack Kanban board showing Q2 Product Launch",
      zoomTitle: "Woodstack — Real Kanban Board View",
    },
    gantt: {
      badge: "02 · TIMELINE & GANTT",
      title: "Real scheduling rigor with FS, SS, FF, and SF dependencies",
      lead: "Switch any board into an interactive Timeline & Gantt chart with resizable spreadsheet columns, color-by-label bars, milestone gates, and full Undo/Redo.",
      bullets: [
        "All four dependency types: FS, SS, FF, and SF",
        "Resizable spreadsheet columns + in-cell assignee picker",
        "Day, Week, and Month zoom levels + Today marker",
        "Multi-step Undo/Redo across schedule shifts",
      ],
      webp: "/assets/screens/real-gantt.webp",
      png: "/assets/screens/real-gantt.png",
      alt: "Real Woodstack Gantt chart with spreadsheet columns and colored schedule bars",
      zoomTitle: "Woodstack — Real Interactive Gantt View",
    },
    ai: {
      badge: "03 · AI PROJECT BUILDER",
      title: "Turn a spoken or typed goal into a structured Gantt plan",
      lead: "Open the AI Project Builder directly on your Gantt chart. Describe your goal by keyboard or voice to generate phases, tasks, milestones, and dependency links live.",
      bullets: [
        "Type or speak prompts right on the Gantt or Timeline view",
        "Auto-generates nested phases, durations, and milestones",
        "Wires logical FS/SS/FF/SF dependency chains automatically",
        "BYO API key or private on-prem LLM endpoint support",
      ],
      webp: "/assets/screens/real-ai-builder.webp",
      png: "/assets/screens/real-ai-builder.png",
      alt: "Real Woodstack AI Project Builder drawer open on the Gantt chart",
      zoomTitle: "Woodstack — Real AI Project Builder",
    },
    workspace: {
      badge: "04 · TEAM & WORKSPACE",
      title: "Built for real teams, permissions, and connected workflows",
      lead: "Run multi-team workspaces securely with accounts, roles, one-time invite links, SSE live updates, global search, and external engineering bridges.",
      bullets: [
        "Multi-user accounts, RBAC roles & invite links",
        "Real-time SSE live updates, calendar & activity feed",
        "Instant global search across boards, cards & comments",
        "Two-way issue tracker sync & interactive whiteboard embeds",
      ],
      webp: "/assets/screens/real-kanban.webp",
      png: "/assets/screens/real-kanban.png",
      alt: "Real Woodstack workspace showing team avatars, search, activity feed, and live board controls",
      zoomTitle: "Woodstack — Team & Workspace Controls",
    },
  };

  const spotlight = document.getElementById("featureSpotlight");
  const featurePills = document.querySelectorAll(".feature-pill");
  const featureMinis = document.querySelectorAll(".feature-mini");

  function renderFeature(key) {
    const f = featureData[key];
    if (!f || !spotlight) return;
    spotlight.innerHTML =
      '<div>' +
        '<div class="spotlight-badge">' + f.badge + '</div>' +
        '<h3>' + f.title + '</h3>' +
        '<p class="lead">' + f.lead + '</p>' +
        '<ul class="check-list">' +
          f.bullets.map((b) => '<li><span class="check-icon">✓</span><span>' + b + '</span></li>').join("") +
        '</ul>' +
      '</div>' +
      '<div class="spotlight-shot js-zoomable" data-zoom-src="' + f.png + '" data-zoom-title="' + f.zoomTitle + '">' +
        '<picture>' +
          '<source srcset="' + f.webp + '" type="image/webp" />' +
          '<img src="' + f.png + '" alt="' + f.alt + '" loading="lazy" />' +
        '</picture>' +
        '<span class="zoom-pill">🔍 Zoom</span>' +
      '</div>';

    featurePills.forEach((p) => {
      const act = p.getAttribute("data-feature") === key;
      p.classList.toggle("active", act);
      p.setAttribute("aria-selected", String(act));
    });
    featureMinis.forEach((m) => {
      m.classList.toggle("active", m.getAttribute("data-feature-card") === key);
    });
  }

  renderFeature("kanban");

  featurePills.forEach((p) => {
    p.addEventListener("click", () => renderFeature(p.getAttribute("data-feature")));
  });

  featureMinis.forEach((m) => {
    const activate = () => renderFeature(m.getAttribute("data-feature-card"));
    m.addEventListener("click", activate);
    m.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        activate();
      }
    });
  });

  /* 6. Pricing Monthly / Annual Toggle + Plan Pre-fill */
  const billAnnual = document.getElementById("billAnnual");
  const billMonthly = document.getElementById("billMonthly");

  function setBilling(mode) {
    if (billAnnual) billAnnual.classList.toggle("active", mode === "annual");
    if (billMonthly) billMonthly.classList.toggle("active", mode === "monthly");
    document.querySelectorAll(".price-value[data-annual]").forEach((el) => {
      el.textContent = mode === "annual" ? el.getAttribute("data-annual") : el.getAttribute("data-monthly");
    });
    document.querySelectorAll(".price-note[data-annual-note]").forEach((el) => {
      el.textContent = mode === "annual" ? el.getAttribute("data-annual-note") : el.getAttribute("data-monthly-note");
    });
  }

  if (billAnnual) billAnnual.addEventListener("click", () => setBilling("annual"));
  if (billMonthly) billMonthly.addEventListener("click", () => setBilling("monthly"));

  const planSelect = document.getElementById("trialPlan");
  /* Public-beta plans. data-plan on the CTA is the source of truth; legacy data-tier names still map. */
  const tierToPlan = { "Team": "team", "Business": "business", "Enterprise On-Prem": "enterprise" };
  const planDeployment = { "cloud-beta": "cloud", "founding-team": "cloud", "self-hosted": "self-hosted" };
  document.querySelectorAll(".plan-select-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const plan = btn.getAttribute("data-plan") || tierToPlan[btn.getAttribute("data-tier") || ""];
      if (!planSelect || !plan) return;
      const known = Array.prototype.some.call(planSelect.options, (o) => o.value === plan);
      if (!known) return;
      planSelect.value = plan;
      const deploy = planDeployment[plan];
      if (deploy && trialForm) {
        const radio = trialForm.querySelector('input[name="deployment"][value="' + deploy + '"]');
        if (radio) radio.checked = true;
      }
    });
  });

  /* 7. FAQ Accordion */
  document.querySelectorAll(".faq-trigger").forEach((trigger) => {
    trigger.addEventListener("click", () => {
      const item = trigger.closest(".faq-item");
      if (!item) return;
      const isOpen = item.classList.toggle("open");
      trigger.setAttribute("aria-expanded", String(isOpen));
    });
  });

  /* 8. Production Trial Signup — POST JSON to ${API_BASE}/api/trial
   *
   * API_BASE resolution order:
   *   1. window.WOODSTACK_API_BASE (set in /config.js) when it is a non-empty string
   *   2. <meta name="woodstack-api-base" content="..."> when it is a non-empty string
   *   3. "" (same-origin), so the request goes to /api/trial on the site's own host
   */
  function resolveApiBase() {
    let base = "";
    if (typeof window.WOODSTACK_API_BASE === "string" && window.WOODSTACK_API_BASE.trim()) {
      base = window.WOODSTACK_API_BASE.trim();
    } else {
      const meta = document.querySelector('meta[name="woodstack-api-base"]');
      if (meta && (meta.getAttribute("content") || "").trim()) base = meta.getAttribute("content").trim();
    }
    return base.replace(/\/+$/, "");
  }

  /* Conversion signal for a successful trial request. Fires only after a 2xx
   * response from /api/trial, once per successful request. No third-party tags
   * are loaded here; listeners can be added later once privacy review clears them. */
  function notifyTrialSubmitted(payload) {
    const detail = {
      planInterest: payload.planInterest,
      teamSize: payload.teamSize,
      deployment: payload.deployment,
      source: payload.source,
      utm: payload.utm,
    };
    try {
      window.dispatchEvent(new CustomEvent("woodstack:trial_submitted", { detail }));
    } catch (_) {}
    try {
      if (Array.isArray(window.dataLayer)) {
        window.dataLayer.push({
          event: "woodstack_trial_submitted",
          plan_interest: payload.planInterest,
          team_size: payload.teamSize,
          deployment: payload.deployment,
          source: payload.source,
        });
      }
    } catch (_) {}
  }

  const trialForm = document.getElementById("trialForm");
  const formError = document.getElementById("formError");
  const formSuccess = document.getElementById("formSuccess");
  const formSuccessDetail = document.getElementById("formSuccessDetail");
  const resetFormBtn = document.getElementById("resetFormBtn");
  const trialSubmit = document.getElementById("trialSubmit");
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

  function showError(message, focusEl) {
    if (formError) {
      formError.textContent = message;
      formError.classList.add("visible");
    }
    if (focusEl && typeof focusEl.focus === "function") focusEl.focus();
  }

  function clearError() {
    if (formError) {
      formError.textContent = "";
      formError.classList.remove("visible");
    }
  }

  function setLoading(loading) {
    if (!trialSubmit) return;
    trialSubmit.disabled = loading;
    trialSubmit.classList.toggle("is-loading", loading);
    trialSubmit.setAttribute("aria-busy", String(loading));
    trialSubmit.textContent = loading ? "Sending your request…" : "Request my workspace";
  }

  if (trialForm) {
    trialForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      clearError();

      const nameEl = document.getElementById("trialName");
      const emailEl = document.getElementById("trialEmail");
      const companyEl = document.getElementById("trialCompany");
      const sizeEl = document.getElementById("trialSize");
      const planEl = document.getElementById("trialPlan");
      const deployEl = trialForm.querySelector('input[name="deployment"]:checked');
      const honeypot = document.getElementById("trialWebsite");

      const name = (nameEl?.value || "").trim();
      const email = (emailEl?.value || "").trim();
      const company = (companyEl?.value || "").trim();
      const teamSize = (sizeEl?.value || "").trim();
      const planInterest = (planEl?.value || "").trim();
      const deployment = deployEl ? deployEl.value : "";

      if (!name) return showError("Please enter your name.", nameEl);
      if (!email || !EMAIL_RE.test(email)) return showError("Please enter a valid work email address.", emailEl);
      if (!company) return showError("Please enter your company or team name.", companyEl);
      if (!teamSize) return showError("Please select your team size.", sizeEl);
      if (!planInterest) return showError("Please select the plan you are interested in.", planEl);
      if (deployment !== "cloud" && deployment !== "self-hosted") {
        return showError("Please choose Cloud or Self-Hosted.", trialForm.querySelector('input[name="deployment"]'));
      }

      // Silently drop obvious bot submissions that filled the hidden field.
      if (honeypot && honeypot.value) return;

      const attribution = getAttribution();

      const payload = {
        email,
        name,
        company,
        teamSize,
        planInterest,
        deployment,
        source: window.location.pathname || "/",
        pageUrl: attributedPageUrl(attribution.effective),
        referrer: document.referrer || "",
        submittedAt: new Date().toISOString(),
        utm: attribution.utm,
        clickIds: attribution.clickIds,
        landingPage: attribution.landingPage,
        initialReferrer: attribution.initialReferrer,
      };

      setLoading(true);
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 20000) : null;

      try {
        const res = await fetch(resolveApiBase() + "/api/trial", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(payload),
          signal: controller ? controller.signal : undefined,
        });
        if (timer) clearTimeout(timer);

        if (!res.ok) {
          let detail = "";
          try {
            const data = await res.json();
            if (data && typeof data.error === "string") detail = data.error;
            else if (data && typeof data.message === "string") detail = data.message;
          } catch (_) {}
          if (res.status === 429) {
            showError("Too many requests right now. Please wait a minute and try again.");
          } else if (res.status >= 400 && res.status < 500) {
            showError(detail || "We couldn't accept that request. Please check your details and try again.");
          } else {
            showError("Our signup service is temporarily unavailable. Please try again shortly, or email support@woodstack.ai.");
          }
          return;
        }

        trialForm.hidden = true;
        trialForm.style.display = "none";
        if (formSuccess && formSuccessDetail) {
          formSuccessDetail.textContent =
            "Thanks, " + name + ". We received your request for " + company +
            " and will follow up at " + email + ". No credit card is required.";
          formSuccess.classList.add("visible");
          formSuccess.focus();
        }
        notifyTrialSubmitted(payload);
      } catch (err) {
        if (timer) clearTimeout(timer);
        const timedOut = err && err.name === "AbortError";
        showError(
          timedOut
            ? "The request timed out. Please check your connection and try again."
            : "We couldn't reach the signup service. Please check your connection and try again, or email support@woodstack.ai."
        );
      } finally {
        setLoading(false);
      }
    });
  }

  if (resetFormBtn && trialForm && formSuccess) {
    resetFormBtn.addEventListener("click", () => {
      trialForm.reset();
      trialForm.hidden = false;
      trialForm.style.display = "grid";
      formSuccess.classList.remove("visible");
      clearError();
      const first = document.getElementById("trialName");
      if (first) first.focus();
    });
  }

  /* ==========================================================================
     9. v2 Hero 5-View Stage Switcher (Agent Orchestra default, Speak-to-Build, Kanban, Gantt, Mobile)
     ========================================================================== */
  const v2ViewMeta = {
    orchestra: {
      url: "app.woodstack.ai/workspace/agent-orchestra",
      caption: "Agent Orchestra · Speak-to-Build, MCP agents and the Agent Approval Gate",
    },
    ai: {
      url: "app.woodstack.ai/workspace/speak-to-build",
      caption: "Real Woodstack UI · Speak-to-Build AI workspace generator",
    },
    kanban: {
      url: "app.woodstack.ai/workspace/kanban",
      caption: "Real Woodstack UI · Kanban board with WIP limits and priorities",
    },
    gantt: {
      url: "app.woodstack.ai/workspace/gantt",
      caption: "Real Woodstack UI · Gantt timeline with dependencies and milestones",
    },
    mobile: {
      url: "app.woodstack.ai/mobile/workspace",
      caption: "Real Woodstack UI · Responsive mobile workspace",
    },
  };

  const v2Tabs = document.querySelectorAll(".view-tab[data-view]");
  const v2Panels = document.querySelectorAll(".screen-panel[data-panel]");
  const stageCaption = document.getElementById("stageCaption");
  const chromeUrl = document.getElementById("chromeUrl");

  if (v2Tabs.length && v2Panels.length) {
    v2Tabs.forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.getAttribute("data-view");
        const meta = v2ViewMeta[key];
        if (!meta) return;
        v2Tabs.forEach((t) => {
          const active = t === btn;
          t.classList.toggle("is-active", active);
          t.setAttribute("aria-selected", String(active));
        });
        v2Panels.forEach((p) => {
          p.classList.toggle("is-active", p.getAttribute("data-panel") === key);
        });
        if (stageCaption) stageCaption.textContent = meta.caption;
        if (chromeUrl) chromeUrl.textContent = meta.url;
      });
    });
  }

  /* Support v2 .price-amount & .price-cadence classes on billing toggle */
  const v2BillBtns = document.querySelectorAll(".billing-btn[data-billing]");
  if (v2BillBtns.length) {
    v2BillBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        const mode = btn.getAttribute("data-billing");
        v2BillBtns.forEach((b) => {
          const active = b === btn;
          b.classList.toggle("is-active", active);
          b.setAttribute("aria-pressed", String(active));
        });
        document.querySelectorAll(".price-amount[data-annual]").forEach((el) => {
          el.textContent = mode === "annual" ? el.getAttribute("data-annual") : el.getAttribute("data-monthly");
        });
        document.querySelectorAll(".price-cadence[data-annual-note]").forEach((el) => {
          el.textContent = mode === "annual" ? el.getAttribute("data-annual-note") : el.getAttribute("data-monthly-note");
        });
      });
    });
  }

  /* Carry a plan selected on another page (e.g. /switch-from-*) to the homepage form.
     Existing attribution query parameters are preserved. */
  const crossPagePlans = ["cloud-beta", "founding-team", "self-hosted", "enterprise"];
  if (!planSelect) {
    document.querySelectorAll("a.plan-select-btn[data-plan]").forEach((link) => {
      const plan = link.getAttribute("data-plan");
      if (crossPagePlans.indexOf(plan) === -1) return;
      let url;
      try { url = new URL(link.getAttribute("href"), window.location.href); } catch (_) { return; }
      if (url.origin !== window.location.origin || url.pathname !== "/" || url.hash !== "#trial") return;
      url.searchParams.set("plan", plan);
      link.setAttribute("href", "/" + url.search + "#trial");
    });
  } else if (window.location.hash === "#trial") {
    const requestedPlan = new URLSearchParams(window.location.search).get("plan");
    if (crossPagePlans.indexOf(requestedPlan) !== -1) {
      const knownPlan = Array.prototype.some.call(planSelect.options, (o) => o.value === requestedPlan);
      if (knownPlan) {
        planSelect.value = requestedPlan;
        const requestedDeployment = planDeployment[requestedPlan];
        if (requestedDeployment && trialForm) {
          const radio = trialForm.querySelector('input[name="deployment"][value="' + requestedDeployment + '"]');
          if (radio) radio.checked = true;
        }
      }
    }
  }

})();
