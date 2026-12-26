// "View photo" on a manager's timecard: loads one clock photo when it's asked for, next to the
// employee's comparison photo when one has been chosen. Used by both manager screens.
// `call(method, punchId)` talks to /api/punch-photo with the page's own sign-in.
export function photoControl(punchId, name, call, { doc = document, canEdit = true } = {}) {
  const make = (tag, props = {}, ...children) => { const node = Object.assign(doc.createElement(tag), props); node.append(...children); return node; };
  const wrap = make("div"); wrap.style.cssText = "width:100%;margin-top:4px";
  const button = make("button", { type: "button", className: "link link-button", textContent: "View photo" });
  const area = make("div", { hidden: true });
  const figure = (src, caption) => { const image = make("img", { src, alt: `${caption}: ${name}` }); image.style.cssText = "display:block;width:100%;border-radius:10px";
    const text = make("figcaption", { textContent: caption }); text.style.cssText = "font-size:12px;margin-top:4px;color:#716254";
    const node = make("figure", {}, image, text); node.style.cssText = "margin:0;flex:1 1 130px;max-width:220px"; return node; };
  button.addEventListener("click", async event => {
    event.stopPropagation();
    if (!area.hidden) { area.hidden = true; area.replaceChildren(); button.textContent = "View photo"; return; }
    button.disabled = true;
    try {
      const data = await call("GET", punchId);
      const row = make("div", {}, figure(data.photo, "This punch")); row.style.cssText = "display:flex;gap:10px;margin:8px 0";
      if (data.reference) row.append(figure(data.reference, "Comparison photo"));
      area.replaceChildren(row);
      if (canEdit) {
        const keep = make("button", { type: "button", className: "link link-button", textContent: data.reference ? "Use this as the comparison photo instead" : `This is ${name}: use as the comparison photo` });
        keep.addEventListener("click", async e => { e.stopPropagation(); keep.disabled = true;
          try { await call("POST", punchId); keep.textContent = "Saved as the comparison photo"; } catch (error) { keep.textContent = error.message; } });
        area.append(keep);
      }
      area.hidden = false; button.textContent = "Hide photo";
    } catch (error) { area.replaceChildren(make("span", { textContent: error.message })); area.hidden = false; button.textContent = "Hide photo"; }
    finally { button.disabled = false; }
  });
  wrap.append(button, area);
  return wrap;
}
