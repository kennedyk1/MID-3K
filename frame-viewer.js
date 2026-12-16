import { colorizeThermal } from "./viridis.js";

(() => {
  const byId = id => document.getElementById(id);
  const viewer = byId("frame-viewer");
  const previous = byId("frame-previous");
  const next = byId("frame-next");
  const jump = byId("frame-number");
  const retry = byId("frame-retry");
  const status = byId("frame-status");
  const viridis = byId("frame-viridis");
  const keys = ["rgb", "thermal", "depth", "intensity"];
  const labels = { rgb: "RGB", thermal: "Thermal", depth: "Depth", intensity: "Intensity" };
  const rawRoot = "https://raw.githubusercontent.com/kennedyk1/";
  let frames = [];
  let current;
  let worker;
  let revision = 0;

  function renderMap(frame, key) {
    if (frame !== current || !frame.maps[key]) return;
    const map = frame.maps[key];
    const canvas = byId(`frame-${key}`);
    canvas.width = 640;
    canvas.height = 512;
    canvas.getContext("2d").putImageData(new ImageData(viridis.checked ? map.viridis : map.rgba, 640, 512), 0, 0);
    canvas.dataset.frame = frame.name;
    canvas.dataset.colormap = viridis.checked ? "viridis" : key === "thermal" ? "original" : "grayscale";
    canvas.setAttribute("aria-label", `${labels[key]} · ${canvas.dataset.colormap} · ${frame.name}`);
    canvas.hidden = false;
    byId(`frame-${key}-placeholder`).hidden = true;
    if (map.limits) {
      const [low, high] = map.limits;
      const scale = key === "depth" ? 0.004 : 1;
      const unit = key === "depth" ? "m" : "a.u.";
      byId(`frame-${key}-scale`).textContent = `Display contrast: ${(low * scale).toFixed(2)}–${(high * scale).toFixed(2)} ${unit}`;
    }
    frame.loaded.add(key);
  }

  viridis.addEventListener("change", () => {
    viewer.dataset.colormap = viridis.checked ? "viridis" : "original";
    if (current) for (const key of ["thermal", "depth", "intensity"]) renderMap(current, key);
  });

  function updateStatus(frame) {
    if (frame !== current) return;
    viewer.dataset.state = frame.failed ? "error" : frame.loaded.size === 4 ? "ready" : "loading";
    viewer.setAttribute("aria-busy", viewer.dataset.state === "loading" ? "true" : "false");
    if (frame.failed) {
      status.textContent = "Could not load all four modalities. Retry this frame or open its original images.";
      retry.hidden = false;
    } else if (frame.loaded.size === 4) {
      status.textContent = "All four modalities loaded for the same frame.";
    } else {
      status.textContent = `Loading frame ${frame.index + 1} of ${frames.length}…`;
    }
  }

  function fail(frame, key, message = `Could not load ${labels[key]}.`) {
    if (frame !== current) return;
    byId(`frame-${key}-placeholder`).textContent = message;
    frame.failed = true;
    updateStatus(frame);
  }

  async function loadPhoto(frame, key) {
    const image = new Image();
    frame.preloads.push(image);
    image.alt = `${labels[key]} · ${frame.name}`;
    image.id = `frame-${key}`;
    image.dataset.frame = frame.name;
    image.dataset.colormap = "original";
    image.decoding = "async";
    if (key === "thermal") image.crossOrigin = "anonymous";
    image.src = frame.urls[key];
    let timer;
    try {
      await Promise.race([image.decode(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Image loading timed out.")), 30000);
      })]);
      if (frame !== current) return;
      if (image.naturalWidth !== 640 || image.naturalHeight !== 512) throw new Error("Unexpected image size.");
      if (key === "thermal") {
        const source = document.createElement("canvas");
        source.width = 640;
        source.height = 512;
        const context = source.getContext("2d", { willReadFrequently: true });
        context.drawImage(image, 0, 0);
        const rgba = context.getImageData(0, 0, 640, 512).data;
        frame.maps.thermal = { rgba, viridis: colorizeThermal(rgba) };
        renderMap(frame, "thermal");
      } else {
        byId(`frame-${key}`).replaceWith(image);
        image.hidden = false;
        byId(`frame-${key}-placeholder`).hidden = true;
        frame.loaded.add(key);
      }
      updateStatus(frame);
    } catch (error) {
      fail(frame, key);
    } finally {
      clearTimeout(timer);
    }
  }

  function showFrame(index) {
    if (!Number.isInteger(index) || index < 0 || index >= frames.length) return;
    for (const image of current?.preloads || []) image.src = "";
    const frame = { index, name: frames[index], revision: ++revision, loaded: new Set(), preloads: [], maps: {} };
    frame.urls = Object.fromEntries(keys.map(key =>
      [key, `${rawRoot}MID-3K-${key}/main/images/${encodeURIComponent(frame.name)}`]));
    current = frame;
    viewer.dataset.frame = frame.name;
    viewer.dataset.index = String(index);
    viewer.dataset.colormap = viridis.checked ? "viridis" : "original";
    viewer.setAttribute("aria-busy", "true");
    previous.disabled = index === 0;
    next.disabled = index + 1 === frames.length;
    jump.value = String(index + 1);
    byId("frame-counter").textContent = `${index + 1} / ${frames.length.toLocaleString("en")}`;
    byId("frame-name").textContent = frame.name;
    retry.hidden = true;
    for (const key of keys) {
      byId(`frame-${key}`).hidden = true;
      const placeholder = byId(`frame-${key}-placeholder`);
      placeholder.hidden = false;
      placeholder.textContent = `Loading ${labels[key]}…`;
      byId(`frame-${key}-source`).href = frame.urls[key];
      if (key === "depth" || key === "intensity") byId(`frame-${key}-scale`).textContent = "";
    }
    const url = new URL(location.href);
    url.searchParams.set("frame", String(index + 1));
    history.replaceState(null, "", url);
    updateStatus(frame);
    loadPhoto(frame, "rgb");
    loadPhoto(frame, "thermal");
    if (worker) worker.postMessage({ revision: frame.revision, urls: frame.urls });
    else for (const key of ["depth", "intensity"]) fail(frame, key, "This browser cannot display the map. Open the original PNG below.");
  }

  function handleMaps({ data }) {
    const frame = current;
    if (!frame || data.revision !== frame.revision) return;
    if (data.type === "error") {
      for (const key of ["depth", "intensity"]) fail(frame, key, data.message);
      return;
    }
    if (data.type !== "maps") return;
    for (const key of ["depth", "intensity"]) {
      frame.maps[key] = data[key];
      renderMap(frame, key);
    }
    updateStatus(frame);
  }

  previous.addEventListener("click", () => showFrame(current.index - 1));
  next.addEventListener("click", () => showFrame(current.index + 1));
  retry.addEventListener("click", () => showFrame(current.index));
  byId("frame-jump").addEventListener("submit", event => {
    event.preventDefault();
    if (jump.reportValidity()) showFrame(jump.valueAsNumber - 1);
  });
  viewer.addEventListener("keydown", event => {
    if (event.target.closest("input, textarea, select") || !current) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      showFrame(current.index + (event.key === "ArrowRight" ? 1 : -1));
    }
  });

  async function start() {
    try {
      const response = await fetch(new URL("./frames.json", document.baseURI));
      if (!response.ok) throw new Error("Could not load the frame list. Reload this page to retry.");
      const names = await response.json();
      if (!Array.isArray(names) || !names.length || new Set(names).size !== names.length ||
          names.some(name => typeof name !== "string" || !/^\d{6}_\d{19}\.png$/.test(name))) {
        throw new Error("The frame list is invalid.");
      }
      frames = names;
      jump.max = String(frames.length);
      jump.disabled = false;
      byId("frame-go").disabled = false;
      try {
        worker = new Worker(new URL("./frame-viewer-worker.js?v=viridis-1", document.baseURI), { type: "module" });
        worker.onmessage = handleMaps;
        worker.onerror = () => {
          if (current) for (const key of ["depth", "intensity"]) fail(current, key);
        };
      } catch (error) {
        worker = null;
      }
      const requested = Number(new URLSearchParams(location.search).get("frame"));
      showFrame(Number.isInteger(requested) && requested >= 1 && requested <= frames.length ? requested - 1 : 0);
    } catch (error) {
      status.textContent = error.message;
      viewer.dataset.state = "error";
    }
  }

  start();
})();
