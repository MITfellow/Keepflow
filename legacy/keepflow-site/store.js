/* Keepflow store interactions: theme, nav, catalog filter, agent sheet, waitlist. */
(function () {
  "use strict";

  var root = document.documentElement;

  /* ---------- Theme ---------- */
  function applyTheme(theme) {
    root.setAttribute("data-theme", theme);
    try {
      localStorage.setItem("keepflow-theme", theme);
    } catch (e) {}
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "dark" ? "#0a0a0c" : "#ffffff");
    document.querySelectorAll("[data-theme-toggle]").forEach(function (btn) {
      btn.setAttribute("aria-pressed", theme === "dark" ? "true" : "false");
      btn.setAttribute(
        "aria-label",
        theme === "dark" ? "Switch to light appearance" : "Switch to dark appearance"
      );
    });
  }

  applyTheme(root.getAttribute("data-theme") === "dark" ? "dark" : "light");

  document.querySelectorAll("[data-theme-toggle]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      applyTheme(root.getAttribute("data-theme") === "dark" ? "light" : "dark");
    });
  });

  /* ---------- Nav ---------- */
  var nav = document.querySelector(".nav");
  if (nav) {
    var onScroll = function () {
      nav.classList.toggle("is-scrolled", window.scrollY > 8);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });

    var burger = nav.querySelector(".nav__burger");
    if (burger) {
      burger.addEventListener("click", function () {
        var open = nav.classList.toggle("is-open");
        burger.setAttribute("aria-expanded", open ? "true" : "false");
      });
      nav.querySelectorAll(".nav__links a").forEach(function (a) {
        a.addEventListener("click", function () {
          nav.classList.remove("is-open");
          burger.setAttribute("aria-expanded", "false");
        });
      });
    }
  }

  /* ---------- Reveal ---------- */
  var reveals = document.querySelectorAll(".reveal");
  if (reveals.length && "IntersectionObserver" in window) {
    var io = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-in");
            io.unobserve(entry.target);
          }
        });
      },
      { rootMargin: "0px 0px -8% 0px", threshold: 0.08 }
    );
    reveals.forEach(function (el) {
      io.observe(el);
    });
  } else {
    reveals.forEach(function (el) {
      el.classList.add("is-in");
    });
  }

  /* ---------- Hero approval demo ---------- */
  document.querySelectorAll("[data-approve]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var on = btn.getAttribute("data-approved") === "true";
      if (on) {
        btn.textContent = "Approve";
        btn.classList.remove("is-approved");
        btn.setAttribute("data-approved", "false");
        btn.setAttribute("aria-pressed", "false");
        return;
      }
      btn.textContent = "Approved ✓";
      btn.classList.add("is-approved");
      btn.setAttribute("data-approved", "true");
      btn.setAttribute("aria-pressed", "true");
      var consoleEl = btn.closest(".console");
      var gate = consoleEl && consoleEl.querySelector(".step.is-gate");
      if (gate) {
        gate.classList.remove("is-gate");
        gate.classList.add("is-running");
        var state = gate.querySelector(".state");
        if (state) state.textContent = "approved";
        var mark = gate.querySelector(".mark");
        if (mark) mark.textContent = "✓";
      }
    });
  });

  /* ---------- Catalog: filter + search ---------- */
  var catalog = document.querySelector("[data-catalog]");
  if (catalog) {
    var cards = Array.prototype.slice.call(catalog.querySelectorAll("[data-agent-card]"));
    var tabs = Array.prototype.slice.call(document.querySelectorAll("[data-filter]"));
    var search = document.querySelector("[data-search]");
    var count = document.querySelector("[data-count]");
    var empty = document.querySelector("[data-empty]");
    var activeFilter = "all";
    var query = "";

    function render() {
      var shown = 0;
      cards.forEach(function (card) {
        var matchCat =
          activeFilter === "all" || card.getAttribute("data-category") === activeFilter;
        var hay = (
          card.getAttribute("data-name") +
          " " +
          card.getAttribute("data-maker") +
          " " +
          card.getAttribute("data-job") +
          " " +
          card.getAttribute("data-category")
        ).toLowerCase();
        var matchQuery = !query || hay.indexOf(query) !== -1;
        var visible = matchCat && matchQuery;
        card.hidden = !visible;
        if (visible) shown++;
      });
      if (count) count.textContent = shown + (shown === 1 ? " agent" : " agents");
      if (empty) empty.hidden = shown !== 0;
    }

    tabs.forEach(function (tab) {
      tab.addEventListener("click", function () {
        tabs.forEach(function (t) {
          t.classList.remove("is-active");
          t.setAttribute("aria-selected", "false");
        });
        tab.classList.add("is-active");
        tab.setAttribute("aria-selected", "true");
        activeFilter = tab.getAttribute("data-filter");
        render();
      });
    });

    if (search) {
      search.addEventListener("input", function () {
        query = search.value.trim().toLowerCase();
        render();
      });
    }

    render();
  }

  /* ---------- Agent sheet ---------- */
  var sheet = document.getElementById("agent-sheet");
  if (sheet && typeof sheet.showModal === "function") {
    var sTile = sheet.querySelector("[data-sheet-tile]");
    var sName = sheet.querySelector("[data-sheet-name]");
    var sMaker = sheet.querySelector("[data-sheet-maker]");
    var sJob = sheet.querySelector("[data-sheet-job]");
    var sBlurb = sheet.querySelector("[data-sheet-blurb]");
    var sScopes = sheet.querySelector("[data-sheet-scopes]");
    var sCat = sheet.querySelector("[data-sheet-category]");
    var sRating = sheet.querySelector("[data-sheet-rating]");
    var sPrice = sheet.querySelector("[data-sheet-price]");
    var sInstall = sheet.querySelector("[data-sheet-install]");

    function openSheet(card) {
      var name = card.getAttribute("data-name") || "Agent";
      if (sTile) {
        sTile.className = "tile tile--" + (card.getAttribute("data-category") || "productivity");
        sTile.innerHTML = card.querySelector(".tile") ? card.querySelector(".tile").innerHTML : "";
      }
      if (sName) sName.textContent = name;
      if (sMaker) sMaker.textContent = card.getAttribute("data-maker") || "";
      if (sJob) sJob.textContent = card.getAttribute("data-job") || "";
      if (sBlurb) sBlurb.textContent = card.getAttribute("data-blurb") || "";
      if (sCat) sCat.textContent = card.getAttribute("data-category-label") || "";
      if (sRating) sRating.textContent = card.getAttribute("data-rating") || "";
      if (sPrice) sPrice.textContent = card.getAttribute("data-price") || "";
      if (sScopes) {
        sScopes.innerHTML = "";
        (card.getAttribute("data-scopes") || "")
          .split("|")
          .filter(Boolean)
          .forEach(function (scope) {
            var chip = document.createElement("span");
            chip.className = "chip";
            chip.textContent = scope;
            sScopes.appendChild(chip);
          });
      }
      if (sInstall) sInstall.setAttribute("aria-label", "Join the waitlist for " + name);
      sheet.showModal();
      document.body.style.overflow = "hidden";
    }

    function closeSheet() {
      sheet.close();
    }

    sheet.addEventListener("close", function () {
      document.body.style.overflow = "";
    });
    sheet.addEventListener("click", function (e) {
      if (e.target === sheet) closeSheet();
    });
    sheet.querySelectorAll("[data-sheet-close]").forEach(function (btn) {
      btn.addEventListener("click", closeSheet);
    });

    document.querySelectorAll("[data-agent-card]").forEach(function (card) {
      card.addEventListener("click", function (e) {
        if (e.target.closest(".get")) return;
        openSheet(card);
      });
      card.addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openSheet(card);
        }
      });
      var get = card.querySelector(".get");
      if (get) {
        get.addEventListener("click", function (e) {
          e.stopPropagation();
          openSheet(card);
        });
      }
    });
  }

  /* ---------- Waitlist ---------- */
  function supabaseClient() {
    var cfg = window.KEEPFLOW_SUPABASE || {};
    if (!window.supabase || !cfg.url || !cfg.key) return null;
    if (!window.__kfClient) {
      window.__kfClient = window.supabase.createClient(cfg.url, cfg.key);
    }
    return window.__kfClient;
  }

  async function submitWaitlist(payload) {
    var client = supabaseClient();
    if (!client) return { ok: false, error: { message: "Waitlist is not configured." } };
    var result = await client.from(payload.table || "waitlist").insert([
      {
        email: payload.email,
        source: payload.source,
        page: payload.page,
        created_at: new Date().toISOString()
      }
    ]);
    if (!result.error) return { ok: true };
    var msg = (result.error.message || "").toLowerCase();
    var code = String(result.error.code || "");
    if (code === "23505" || msg.indexOf("duplicate") !== -1 || msg.indexOf("unique") !== -1 || msg.indexOf("already") !== -1) {
      return { ok: true, duplicate: true };
    }
    return { ok: false, error: result.error };
  }

  document.querySelectorAll("form[data-waitlist]").forEach(function (form) {
    form.addEventListener("submit", async function (e) {
      e.preventDefault();
      var input = form.querySelector('input[type="email"]');
      var email = (input && input.value || "").trim().toLowerCase();
      if (!email) return;
      var btn = form.querySelector('button[type="submit"]');
      var label = btn ? btn.textContent : "";
      if (btn) {
        btn.disabled = true;
        btn.textContent = "Saving...";
      }
      var source = form.getAttribute("data-source") || "site";
      var page = location.pathname;
      if (window.dataLayer) {
        window.dataLayer.push({ event: "waitlist_form_submit", form_location: source });
      }
      var result = await submitWaitlist({ email: email, source: source, page: page });
      if (btn) {
        btn.disabled = false;
        btn.textContent = label;
      }
      var success = form.parentElement.querySelector("[data-waitlist-success]");
      if (!result.ok) {
        if (success) {
          success.style.color = "#b42318";
          success.textContent = "Could not save your spot right now. Please try again.";
          success.style.display = "block";
        }
        return;
      }
      form.style.display = "none";
      if (success) {
        success.style.color = "";
        success.textContent = result.duplicate
          ? "You're already on the list. We'll be in touch."
          : "You're on the list. We'll email you when your spot is ready.";
        success.style.display = "block";
      }
    });
  });

  /* ---------- Year ---------- */
  document.querySelectorAll("[data-year]").forEach(function (el) {
    el.textContent = new Date().getFullYear();
  });
})();
