// ClaudeMom 本地 Artifact 页面增强（同源注入，无外部依赖）：
// 1. 把聊天正文中指向本地 Artifact 的链接渲染成带图标/标题的卡片（点击打开官方 viewer）。
// 2. 暴露 window.__claudeMomOpenArtifact(id) 供本地交互使用。
(() => {
  if (window.__claudeMomArtifactEnhanceLoaded) return;
  window.__claudeMomArtifactEnhanceLoaded = true;

  const UUID_RE = /(?:https?:\/\/[^/\s]*claude\.ai)?\/(?:code\/artifact|cowork-artifact)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
  const cardCache = new Map();

  window.__claudeMomOpenArtifact = (id) => {
    window.open(`/code/artifact/${encodeURIComponent(id)}`, "_blank", "noopener,noreferrer");
  };

  async function fetchMeta(id) {
    if (cardCache.has(id)) return cardCache.get(id);
    const p = fetch(`/api/frame/${encodeURIComponent(id)}`, { credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        const meta = d && d.title ? { title: d.title, favicon: d.favicon || "🎨", typeTitle: d.typeTitle || "Artifact" } : { title: "Artifact", favicon: "🎨", typeTitle: "Artifact" };
        return meta;
      })
      .catch(() => ({ title: "Artifact", favicon: "🎨", typeTitle: "Artifact" }));
    cardCache.set(id, p);
    return p;
  }

  function buildCard(id) {
    const a = document.createElement("a");
    a.href = `/code/artifact/${encodeURIComponent(id)}`;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.dataset.claudeMomArtifactCard = id;
    a.style.cssText = [
      "display:flex", "align-items:center", "gap:12px", "max-width:440px", "padding:12px 14px",
      "margin:8px 0", "border-radius:12px", "border:1px solid rgba(120,120,120,.25)",
      "background:rgba(120,120,120,.06)", "text-decoration:none", "color:inherit", "cursor:pointer",
    ].join(";");
    a.innerHTML = `
      <span class="cm-art-icon" style="font-size:26px;flex:none;width:40px;height:40px;display:flex;align-items:center;justify-content:center;border-radius:9px;background:rgba(120,120,120,.12)">🎨</span>
      <span style="flex:1;min-width:0">
        <span class="cm-art-title" style="display:block;font-weight:600;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">Artifact</span>
        <span class="cm-art-sub" style="display:block;font-size:12px;opacity:.7;margin-top:2px">Artifact · 点击打开</span>
      </span>
      <span style="font-size:16px;opacity:.55">↗</span>
    `;
    a.addEventListener("click", (ev) => {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
      ev.preventDefault();
      ev.stopPropagation();
      window.location.assign(`/code/artifact/${encodeURIComponent(id)}`);
    }, true);
    fetchMeta(id).then((m) => {
      a.querySelector(".cm-art-icon").textContent = m.favicon || "🎨";
      a.querySelector(".cm-art-title").textContent = m.title || "Artifact";
      a.querySelector(".cm-art-sub").textContent = `${m.typeTitle || "Artifact"} · 点击打开`;
    });
    return a;
  }

  function scan(root) {
    if (!root || root.nodeType !== 1) return;
    if (root.closest && root.closest("[data-claude-mom-artifact-card]")) return;
    const links = root.querySelectorAll ? root.querySelectorAll('a[href*="/code/artifact/"], a[href*="/cowork-artifact/"]') : [];
    for (const link of links) {
      if (link.dataset.claudeMomArtifactCard || link.closest("[data-claude-mom-artifact-card]")) continue;
      const m = UUID_RE.exec(link.getAttribute("href") || "");
      if (!m) continue;
      const card = buildCard(m[1].toLowerCase());
      link.replaceWith(card);
    }
  }

  function start() {
    scan(document.body);
    const obs = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const n of m.addedNodes || []) {
          if (n.nodeType === 1) scan(n);
        }
      }
    });
    obs.observe(document.body, { childList: true, subtree: true });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
})();
