/**
 * Study Assist - Content Script Entry Point
 * Initializes the extension and wires modules together
 */

// ============================================
// Module Imports
// ============================================
import { log, state, DEFAULT_ALLOWED_DOMAINS } from "./modules/state.js";
import {
  detectQuestionsOnPage,
  detectVisibleQuestion,
  refreshCurrentQuestion,
  frameHasQuizContent,
  waitForQuizContent,
} from "./modules/detection.js";
import {
  createOverlayContainer,
  createQuickButton,
  highlightDetectedQuestions,
  clearAllHighlights,
  hideOverlay,
  displayAnalysisResult,
  resetQuickAnswer,
  toggleSAButtonVisibility,
  displaySingleQuestion,
  showQuestionsSummary,
} from "./modules/ui.js";
import { setupKeyboardHandlers } from "./modules/keyboard.js";
import {
  handleQuickClick,
  reloadQuickMode,
  triggerQuickAnalysis,
  cancelCurrentRequest,
  analyzeQuestion,
  startQuestionChangeObserver,
} from "./modules/api.js";

import type { DetectedQuestion, Settings } from "../types/index.js";

// ============================================
// Domain Check
// ============================================
async function checkDomainAllowed(): Promise<boolean> {
  try {
    const { settings: result } = await chrome.runtime.sendMessage({ type: "GET_CONTENT_SETTINGS" });
    const allowedDomains: string[] = result.allowedDomains ?? DEFAULT_ALLOWED_DOMAINS;

    const currentHostname = window.location.hostname.toLowerCase();

    const isAllowed = allowedDomains.some((domain: string) => {
      return (
        currentHostname === domain || currentHostname.endsWith("." + domain)
      );
    });

    state.isDomainAllowed = isAllowed;
    return isAllowed;
  } catch (error) {
    console.error("[Study Assist] Error checking domain:", error);
    return false;
  }
}

// ============================================
// Content Observer
// ============================================
function setupContentObserver(): void {
  if (state.contentObserver) return;

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  state.contentObserver = new MutationObserver((_mutations: MutationRecord[]) => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      if (
        state.isActive && state.isDomainAllowed && state.settings.quickMode &&
        !document.getElementById("study-assist-quick-container")
      ) {
        if (frameHasQuizContent()) {
          initQuickButton();
        }
      }
    }, 500);
  });

  state.contentObserver.observe(document.body ?? document.documentElement, {
    childList: true,
    subtree: true,
  });
}

// ============================================
// Quick Button Initialization with Callbacks
// ============================================
function initQuickButton(): void {
  createQuickButton({
    handleQuickClick: (e: MouseEvent) =>
      handleQuickClick(e, {
        detectVisibleQuestion,
        startQuestionChangeObserver,
      }),
  });
}

// ============================================
// Callback wrappers
// ============================================

/** Analyze a question with proper callback wiring */
function analyzeQuestionWithCallbacks(question: DetectedQuestion): Promise<void> {
  return analyzeQuestion(question, {
    detectVisibleQuestion,
    startQuestionChangeObserver,
    showQuestionsSummary: showQuestionsSummaryWithCallbacks,
  });
}

/** Show questions summary with proper callback wiring */
function showQuestionsSummaryWithCallbacks(): Promise<void> {
  return showQuestionsSummary(detectVisibleQuestion, analyzeQuestionWithCallbacks);
}

// ============================================
// Overlay Container Initialization with Callbacks
// ============================================
function initOverlayContainer(): void {
  createOverlayContainer({
    frameHasQuizContent,
    waitForQuizContent,
    handleQuickClick: (e: MouseEvent) =>
      handleQuickClick(e, {
        detectVisibleQuestion,
        startQuestionChangeObserver,
      }),
    showQuestionsSummary: showQuestionsSummaryWithCallbacks,
  });
}

// ============================================
// Keyboard Setup with Callbacks
// ============================================
function initKeyboardHandlers(): void {
  setupKeyboardHandlers({
    triggerQuickAnalysis: () =>
      triggerQuickAnalysis({
        detectVisibleQuestion,
        startQuestionChangeObserver,
      }),
    reloadQuickMode: () =>
      reloadQuickMode({
        detectVisibleQuestion,
        startQuestionChangeObserver,
      }),
    toggleSAButtonVisibility,
    cancelCurrentRequest,
  });
}

// ============================================
// Detection with Callbacks
// ============================================
async function runDetection(): Promise<void> {
  if (!state.isActive || !state.isDomainAllowed) return;
  const result = await detectQuestionsOnPage();
  
  if (result && result.found) {
    if (state.settings.highlightQuestions) {
      highlightDetectedQuestions(analyzeQuestionWithCallbacks);
    }
    // In non-quick mode, auto-show the overlay with the detected question
    if (!state.settings.quickMode) {
      await showQuestionsSummaryWithCallbacks();
    }
  }
}

// ============================================
// Initialization
// ============================================
async function initialize(): Promise<void> {
  try {
    const qaScenario = getQAPageScenario();
    const domainAllowed = qaScenario ? true : await checkDomainAllowed();

    // Load persisted settings regardless of the domain gate so the state always
    // mirrors the user's real preferences (e.g. the QA sandbox runs on a
    // non-allowlisted page but must behave like a real quiz).
    const { settings: result } = await chrome.runtime.sendMessage({ type: "GET_CONTENT_SETTINGS" });

    state.settings.responseMode = result.responseMode ?? "direct";
    state.settings.autoDetect = result.autoDetect ?? true;
    state.settings.highlightQuestions = result.highlightQuestions ?? true;
    state.settings.quickMode = result.quickMode ?? true;
    state.settings.sendImages = result.sendImages ?? false;
    state.settings.buttonPosition = result.buttonPosition ?? "bottom-right";
    state.saButtonHidden = result.saButtonHidden === true;

    if (!domainAllowed) {
      return;
    }

    if (qaScenario) {
      const tab = await chrome.tabs.getCurrent();
      if (!tab?.id) throw new Error("Could not identify QA tab");
      document.documentElement.dataset.studyAssistQaTabId = String(tab.id);
      const registration = await chrome.runtime.sendMessage({ type: "REGISTER_QA_TAB", tabId: tab.id });
      if (!registration?.success) throw new Error(registration?.error || "QA tab registration failed");
    }

    // The extension no longer has a global on/off switch: it is always active
    // and only gated by the domain allowlist (checked above).
    state.isActive = true;
    state.isInitialized = true;

    if (qaScenario) {
      state.isDomainAllowed = true;
      state.settings.quickMode = !qaScenario.fullMode;
      state.settings.highlightQuestions = true;
      injectQAScenario(qaScenario.scenario);
    }

    try {
      if (state.settings.quickMode) {
        initKeyboardHandlers();
      }
    } catch (kbErr) {
      console.error("[Study Assist] Keyboard init error:", kbErr);
    }

    try {
      initOverlayContainer();
    } catch (ovErr) {
      console.error("[Study Assist] Overlay init error:", ovErr);
    }

    if (qaScenario) {
      setTimeout(() => { void runQAPageScenario(qaScenario.fullMode); }, 250);
    } else if (state.isActive && state.settings.autoDetect) {
      setTimeout(() => runDetection(), 1000);
    }

    try {
      setupContentObserver();
    } catch (obsErr) {
      console.error("[Study Assist] Observer init error:", obsErr);
    }
  } catch (error) {
    console.error("[Study Assist] Initialization error:", error);
  }
}

// ============================================
// QA Sandbox (Manual Testing)
// ============================================

type QAScenarioType =
  | "moodle-mcq"
  | "moodle-truefalse"
  | "moodle-match"
  | "moodle-shortanswer"
  | "moodle-numerical"
  | "moodle-gapselect"
  | "moodle-drag-and-drop"
  | "moodle-quiz"
  | "moodle-multi"
  | "netacad-mcq"
  | "netacad-matching"
  | "netacad-quiz";

function getQAPageScenario(): { scenario: QAScenarioType; fullMode: boolean } | null {
  const baseUrl = new URL(chrome.runtime.getURL("qa/qa.html"));
  const current = new URL(window.location.href);
  if (current.origin !== baseUrl.origin || current.pathname !== baseUrl.pathname || current.hash) return null;
  const scenario = current.searchParams.get("scenario") as QAScenarioType | null;
  const fullMode = current.searchParams.get("fullMode");
  const scenarios: QAScenarioType[] = [
    "moodle-mcq", "moodle-truefalse", "moodle-match", "moodle-shortanswer",
    "moodle-numerical", "moodle-gapselect", "moodle-drag-and-drop", "moodle-quiz", "moodle-multi",
    "netacad-mcq", "netacad-matching", "netacad-quiz",
  ];
  if ([...current.searchParams].length !== 2 || !scenario || !scenarios.includes(scenario) ||
      (fullMode !== "true" && fullMode !== "false")) return null;
  return { scenario, fullMode: fullMode === "true" };
}

async function runQAPageScenario(fullMode: boolean): Promise<void> {
  const detectedCount = await runQAPreview();
  if (fullMode) await showQuestionsSummaryWithCallbacks();
  log("[Study Assist] QA preview detected questions:", detectedCount);
}

function clearQASandbox(): void {
  const sandbox = document.getElementById("study-assist-qa-sandbox");
  if (sandbox) sandbox.remove();
}

function makeNetAcadMcqSelectable(mcqView: HTMLElement, groupName: string): void {
  const shadowRoot = mcqView.shadowRoot;
  const prompt = shadowRoot?.querySelector<HTMLElement>(".mcq__body-inner");
  if (!shadowRoot || !prompt) return;

  const items = Array.from(shadowRoot.querySelectorAll<HTMLElement>(".mcq__item"));
  if (items.length === 0) return;

  const promptId = `${groupName}-prompt`;
  prompt.id = promptId;

  const options = document.createElement("div");
  options.className = "qa-netacad-mcq-options";
  options.setAttribute("role", "radiogroup");
  options.setAttribute("aria-labelledby", promptId);
  prompt.after(options);

  items.forEach((item, index) => {
    const optionText = item.querySelector<HTMLElement>(".mcq__item-text-inner");
    if (!optionText) return;

    const radioId = `${groupName}-option-${index + 1}`;
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = groupName;
    radio.id = radioId;
    radio.setAttribute("aria-labelledby", `${radioId}-label`);

    const label = document.createElement("label");
    label.className = optionText.className;
    label.id = `${radioId}-label`;
    label.htmlFor = radioId;
    label.textContent = optionText.textContent;
    optionText.replaceWith(label);

    item.classList.add("qa-netacad-mcq-option");
    item.prepend(radio);
    options.appendChild(item);

    radio.addEventListener("change", () => {
      for (const option of options.querySelectorAll<HTMLElement>(".qa-netacad-mcq-option")) {
        option.classList.toggle("is-selected", option.querySelector<HTMLInputElement>("input[type=radio]")?.checked === true);
      }
    });
  });
}

function injectNetAcadMcq(target: HTMLElement): void {
  target.innerHTML = `
    <div class="qa-block">
      <h3>NetAcad Simulado — Opción múltiple</h3>
      <p class="qa-tip">Usa <strong>SHIFT</strong> para quick mode, o clic en badge para análisis completo.</p>
      <div class="qa-question-title">Pregunta 1</div>
      <mcq-view id="qa-netacad-mcq"></mcq-view>
    </div>
  `;

  const mcqView = target.querySelector("#qa-netacad-mcq") as HTMLElement | null;
  if (!mcqView) return;

  const shadowRoot = mcqView.attachShadow({ mode: "open" });
  shadowRoot.innerHTML = `
    <style>
      .mcq__body-inner { font-size: 16px; margin-bottom: 12px; color: #1f2937; }
      .mcq__item { display: flex; align-items: center; gap: 10px; margin: 8px 0; padding: 10px; border: 1px solid #e5e7eb; border-radius: 8px; background: #fff; transition: background-color 120ms ease, border-color 120ms ease, box-shadow 120ms ease; }
      .mcq__item:hover { border-color: #bfdbfe; background: #f8fbff; }
      .mcq__item:focus-within { outline: 3px solid rgb(59 130 246 / 24%); outline-offset: 1px; }
      .mcq__item.is-selected { border-color: #60a5fa; background: #eff6ff; box-shadow: inset 0 0 0 1px rgb(59 130 246 / 8%); }
      .mcq__item-text-inner { flex: 1; font-size: 14px; color: #111827; cursor: pointer; }
      .qa-netacad-mcq-options input[type="radio"] { flex: 0 0 auto; width: 17px; height: 17px; margin: 0; accent-color: #2563eb; cursor: pointer; }
    </style>
    <div class="mcq__body-inner">¿Cuál capa del modelo OSI se encarga del enrutamiento?</div>
    <div class="mcq__item"><div class="mcq__item-text-inner">Capa Física</div></div>
    <div class="mcq__item"><div class="mcq__item-text-inner">Capa de Enlace</div></div>
    <div class="mcq__item"><div class="mcq__item-text-inner">Capa de Red</div></div>
    <div class="mcq__item"><div class="mcq__item-text-inner">Capa de Aplicación</div></div>
  `;
  makeNetAcadMcqSelectable(mcqView, "qa-netacad-mcq");
}

function injectNetAcadMatching(target: HTMLElement): void {
  target.innerHTML = `
    <div class="qa-block">
      <h3>NetAcad Simulado — Matching</h3>
      <p class="qa-tip">En quick mode la respuesta se mostrará como pares (ej. <strong>A-2</strong>).</p>
      <div class="qa-question-title">Pregunta 1</div>
      <object-matching-view id="qa-netacad-matching"></object-matching-view>
    </div>
  `;

  const matchingView = target.querySelector("#qa-netacad-matching") as HTMLElement | null;
  if (!matchingView) return;

  const shadowRoot = matchingView.attachShadow({ mode: "open" });
  shadowRoot.innerHTML = `
    <style>
      .component__body-inner { font-size: 16px; margin-bottom: 12px; color: #1f2937; }
      .objectMatching-category-item,
      .objectMatching-option-item {
        display: flex;
        align-items: center;
        gap: 8px;
        margin: 6px 0;
        padding: 8px;
        border: 1px solid #e5e7eb;
        border-radius: 8px;
        background: #fff;
      }
      .category-item-number { font-weight: 700; min-width: 20px; }
      .category-item-text { color: #111827; }
    </style>
    <div class="component__body-inner">Relaciona cada protocolo con su puerto por defecto.</div>
    <div class="objectMatching-category-item"><span class="category-item-number">A</span><span class="category-item-text">HTTP</span></div>
    <div class="objectMatching-category-item"><span class="category-item-number">B</span><span class="category-item-text">HTTPS</span></div>
    <div class="objectMatching-category-item"><span class="category-item-number">C</span><span class="category-item-text">SSH</span></div>
    <hr />
    <div class="objectMatching-option-item"><span class="category-item-text">443</span></div>
    <div class="objectMatching-option-item"><span class="category-item-text">22</span></div>
    <div class="objectMatching-option-item"><span class="category-item-text">80</span></div>
  `;
}

function injectMoodleShortAnswer(target: HTMLElement): void {
  target.innerHTML = `
    <div class="qa-block">
      <h3>Moodle Simulado — Respuesta corta (Short Answer)</h3>
      <p class="qa-tip">La IA responderá con texto libre. Respuesta esperada: <strong>HyperText Transfer Protocol</strong>.</p>
      <div class="que shortanswer">
        <div class="info"><h3 class="no">Pregunta <span class="qno">1</span></h3></div>
        <div class="content">
          <div class="formulation clearfix">
            <div class="qtext">¿Qué significa el acrónimo <strong>HTTP</strong> en el contexto de la World Wide Web?</div>
            <div class="answer">
              <input type="text" class="form-control d-inline" size="30" placeholder="Escribe tu respuesta aquí" />
            </div>
          </div>
        </div>
      </div>
    </div>
  `;
}

function injectMoodleNumerical(target: HTMLElement): void {
  target.innerHTML = `
    <div class="qa-block">
      <h3>Moodle Simulado — Numérica (Numerical)</h3>
      <p class="qa-tip">La IA responderá con un número. Respuesta esperada: <strong>32</strong>.</p>
      <div class="que numerical">
        <div class="info"><h3 class="no">Pregunta <span class="qno">1</span></h3></div>
        <div class="content">
          <div class="formulation clearfix">
            <div class="qtext">¿Cuántos bits tiene una dirección IPv4?</div>
            <div class="answer">
              <input type="text" class="form-control d-inline" size="15" placeholder="Respuesta numérica" />
            </div>
          </div>
        </div>
      </div>
    </div>
  `;
}

function injectMoodleGapSelect(target: HTMLElement): void {
  target.innerHTML = `
    <div class="qa-block">
      <h3>Moodle Simulado — Selecciona las palabras faltantes (Select Missing Words)</h3>
      <p class="qa-tip">Respuesta esperada: <strong>[[1]]=HTTP, [[2]]=80, [[3]]=HTTPS, [[4]]=443</strong>.</p>
      <div class="que gapselect">
        <div class="info"><h3 class="no">Pregunta <span class="qno">1</span></h3></div>
        <div class="content">
          <div class="formulation clearfix">
            <div class="qtext">El protocolo
              <select name="resp_1">
                <option value="0">Elegir...</option>
                <option value="1">HTTP</option>
                <option value="2">FTP</option>
                <option value="3">SSH</option>
              </select>
              utiliza el puerto
              <select name="resp_2">
                <option value="0">Elegir...</option>
                <option value="1">80</option>
                <option value="2">21</option>
                <option value="3">22</option>
              </select>
              para comunicación no cifrada, mientras que
              <select name="resp_3">
                <option value="0">Elegir...</option>
                <option value="1">HTTP</option>
                <option value="2">HTTPS</option>
                <option value="3">FTP</option>
              </select>
              usa el puerto
              <select name="resp_4">
                <option value="0">Elegir...</option>
                <option value="1">80</option>
                <option value="2">443</option>
                <option value="3">8080</option>
              </select>
              para comunicación cifrada.
            </div>
          </div>
        </div>
      </div>
    </div>
  `;
}

function injectMoodleMatch(target: HTMLElement): void {
  target.innerHTML = `
    <div class="qa-block">
      <h3>Moodle Simulado — Relacionar (Match)</h3>
      <p class="qa-tip">Respuesta esperada: <strong>A-2, B-1, C-3</strong> (categoría-opción).</p>
      <div class="que match">
        <div class="info"><h3 class="no">Pregunta <span class="qno">1</span></h3></div>
        <div class="content">
          <div class="formulation clearfix">
            <div class="qtext">Relaciona cada capa del modelo OSI con su función principal.</div>
            <div class="ablock">
              <table class="answer">
                <tbody>
                  <tr class="r0">
                    <td class="text">Enrutamiento lógico de paquetes</td>
                    <td class="control">
                      <select>
                        <option value="0">Elegir...</option>
                        <option value="1">Capa Física</option>
                        <option value="2">Capa de Red</option>
                        <option value="3">Capa de Transporte</option>
                      </select>
                    </td>
                  </tr>
                  <tr class="r1">
                    <td class="text">Transmisión de bits por el medio físico</td>
                    <td class="control">
                      <select>
                        <option value="0">Elegir...</option>
                        <option value="1">Capa Física</option>
                        <option value="2">Capa de Red</option>
                        <option value="3">Capa de Transporte</option>
                      </select>
                    </td>
                  </tr>
                  <tr class="r0">
                    <td class="text">Control de flujo y segmentación extremo a extremo</td>
                    <td class="control">
                      <select>
                        <option value="0">Elegir...</option>
                        <option value="1">Capa Física</option>
                        <option value="2">Capa de Red</option>
                        <option value="3">Capa de Transporte</option>
                      </select>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;
}

/**
 * Attaches prev/next navigation logic to a quiz container that has .qa-slide elements.
 * Dispatches 'study-assist-navigate' on window after each slide change so the content
 * script re-runs detection automatically.
 */
function attachQANavigation(container: HTMLElement): void {
  const slides = Array.from(container.querySelectorAll<HTMLElement>(".qa-slide"));
  if (slides.length === 0) return;

  let current = 0;

  const prevBtn = container.querySelector<HTMLButtonElement>("#qa-nav-prev");
  const nextBtn = container.querySelector<HTMLButtonElement>("#qa-nav-next");
  const progressEl = container.querySelector<HTMLElement>(".qa-quiz-progress");

  function update(): void {
    slides.forEach((slide, i) => {
      slide.style.display = i === current ? "" : "none";
    });
    if (prevBtn) prevBtn.disabled = current <= 0;
    if (nextBtn) nextBtn.disabled = current >= slides.length - 1;
    if (progressEl) progressEl.textContent = `Pregunta ${current + 1} de ${slides.length}`;
    window.dispatchEvent(new CustomEvent("study-assist-navigate"));
  }

  if (prevBtn) prevBtn.addEventListener("click", () => { if (current > 0) { current--; update(); } });
  if (nextBtn) nextBtn.addEventListener("click", () => { if (current < slides.length - 1) { current++; update(); } });
}

function injectNetAcadQuiz(target: HTMLElement): void {
  target.innerHTML = `
    <div class="qa-quiz-header">
      <span class="qa-quiz-platform">🔵 NetAcad — Quiz Real</span>
      <div class="qa-quiz-nav">
        <button class="qa-sandbox-nav-btn" id="qa-nav-prev" disabled>← Anterior</button>
        <span class="qa-quiz-progress">Pregunta 1 de 2</span>
        <button class="qa-sandbox-nav-btn" id="qa-nav-next">Siguiente →</button>
      </div>
    </div>
    <div class="qa-slide" data-slide="0">
      <div class="qa-block">
        <h3>Opción múltiple (MCQ)</h3>
        <mcq-view id="qa-netacad-quiz-mcq"></mcq-view>
      </div>
    </div>

    <div class="qa-slide" data-slide="1" style="display:none">
      <div class="qa-block">
        <h3>Relacionar (Matching)</h3>
        <p class="qa-tip">En quick mode la respuesta se mostrará como pares (ej. <strong>A-2</strong>).</p>
        <object-matching-view id="qa-netacad-quiz-matching"></object-matching-view>
      </div>
    </div>
  `;

  // MCQ shadow DOM
  const mcqView = target.querySelector("#qa-netacad-quiz-mcq") as HTMLElement | null;
  if (mcqView) {
    const sr = mcqView.attachShadow({ mode: "open" });
    sr.innerHTML = `
      <style>
        .mcq__body-inner { font-size: 16px; margin-bottom: 12px; color: #1f2937; }
        .mcq__item { display: flex; align-items: center; gap: 10px; margin: 8px 0; padding: 10px; border: 1px solid #e5e7eb; border-radius: 8px; background: #fff; transition: background-color 120ms ease, border-color 120ms ease, box-shadow 120ms ease; }
        .mcq__item:hover { border-color: #bfdbfe; background: #f8fbff; }
        .mcq__item:focus-within { outline: 3px solid rgb(59 130 246 / 24%); outline-offset: 1px; }
        .mcq__item.is-selected { border-color: #60a5fa; background: #eff6ff; box-shadow: inset 0 0 0 1px rgb(59 130 246 / 8%); }
        .mcq__item-text-inner { flex: 1; font-size: 14px; color: #111827; cursor: pointer; }
        .qa-netacad-mcq-options input[type="radio"] { flex: 0 0 auto; width: 17px; height: 17px; margin: 0; accent-color: #2563eb; cursor: pointer; }
      </style>
      <div class="mcq__body-inner">¿Cuál capa del modelo OSI se encarga del enrutamiento lógico de paquetes?</div>
      <div class="mcq__item"><div class="mcq__item-text-inner">Capa Física</div></div>
      <div class="mcq__item"><div class="mcq__item-text-inner">Capa de Enlace de Datos</div></div>
      <div class="mcq__item"><div class="mcq__item-text-inner">Capa de Red</div></div>
      <div class="mcq__item"><div class="mcq__item-text-inner">Capa de Transporte</div></div>
    `;
    makeNetAcadMcqSelectable(mcqView, "qa-netacad-quiz-mcq");
  }

  // Matching shadow DOM
  const matchingView = target.querySelector("#qa-netacad-quiz-matching") as HTMLElement | null;
  if (matchingView) {
    const sr = matchingView.attachShadow({ mode: "open" });
    sr.innerHTML = `
      <style>
        .component__body-inner { font-size: 16px; margin-bottom: 12px; color: #1f2937; }
        .objectMatching-category-item,
        .objectMatching-option-item {
          display: flex; align-items: center; gap: 8px;
          margin: 6px 0; padding: 8px;
          border: 1px solid #e5e7eb; border-radius: 8px; background: #fff;
        }
        .category-item-number { font-weight: 700; min-width: 20px; }
      </style>
      <div class="component__body-inner">Relaciona cada protocolo con su puerto por defecto.</div>
      <div class="objectMatching-category-item"><span class="category-item-number">A</span><span class="category-item-text">HTTP</span></div>
      <div class="objectMatching-category-item"><span class="category-item-number">B</span><span class="category-item-text">HTTPS</span></div>
      <div class="objectMatching-category-item"><span class="category-item-number">C</span><span class="category-item-text">SSH</span></div>
      <hr />
      <div class="objectMatching-option-item"><span class="category-item-text">443</span></div>
      <div class="objectMatching-option-item"><span class="category-item-text">22</span></div>
      <div class="objectMatching-option-item"><span class="category-item-text">80</span></div>
    `;
  }

  attachQANavigation(target);
}

/**
 * Moodle page with SEVERAL questions visible at once (no pagination).
 * Mirrors a real educa-t exam page: all .que blocks are rendered together
 * so SHIFT answers every visible question (multi-question QuickMode).
 */
function injectMoodleMulti(target: HTMLElement): void {
  target.innerHTML = `
    <div class="qa-block">
      <h3>Moodle Simulado — Varias preguntas visibles</h3>
      <p class="qa-tip">Las 3 preguntas están visibles a la vez. Usa <strong>SHIFT</strong> para responderlas todas (ej. <strong>4:V, 5:B, 6:C</strong>).</p>
      <div class="que truefalse">
        <div class="info"><h3 class="no">Pregunta <span class="qno">4</span></h3></div>
        <div class="qtext">La seguridad activa se utiliza dia a dia para evitar cualquier tipo de ataque.</div>
        <div class="answer">
          <div class="r0">
            <input type="radio" name="qa_multi_4" value="1" id="qa_multi_4_true" />
            <label for="qa_multi_4_true" class="ms-1">Verdadero</label>
          </div>
          <div class="r1">
            <input type="radio" name="qa_multi_4" value="0" id="qa_multi_4_false" />
            <label for="qa_multi_4_false" class="ms-1">Falso</label>
          </div>
        </div>
      </div>
      <div class="que multichoice">
        <div class="info"><h3 class="no">Pregunta <span class="qno">5</span></h3></div>
        <div class="qtext">Consiste en asegurar que los recursos del sistema se utilicen como se decidio.</div>
        <div class="answer">
          <div class="r0"><span class="answernumber">a.</span><div class="flex-fill">Base de datos</div></div>
          <div class="r1"><span class="answernumber">b.</span><div class="flex-fill">Seguridad Informatica</div></div>
          <div class="r0"><span class="answernumber">c.</span><div class="flex-fill">Derecho Informatico</div></div>
          <div class="r1"><span class="answernumber">d.</span><div class="flex-fill">Auditoria Informatica</div></div>
        </div>
      </div>
      <div class="que multichoice">
        <div class="info"><h3 class="no">Pregunta <span class="qno">6</span></h3></div>
        <div class="qtext">Las acciones de esta fase deben darse regularmente para lograr resultados favorables.</div>
        <div class="answer">
          <div class="r0"><span class="answernumber">a.</span><div class="flex-fill">Verificar</div></div>
          <div class="r1"><span class="answernumber">b.</span><div class="flex-fill">Hacer</div></div>
          <div class="r0"><span class="answernumber">c.</span><div class="flex-fill">Actuar</div></div>
          <div class="r1"><span class="answernumber">d.</span><div class="flex-fill">Planificar</div></div>
        </div>
      </div>
    </div>
  `;
}

/** Add native single-choice controls while preserving Moodle selectors and option text. */
function makeMoodleMcqOptionsSelectable(container: HTMLElement): void {
  const questions = Array.from(container.querySelectorAll<HTMLElement>(".que.multichoice"));

  questions.forEach((question, questionIndex) => {
    const prompt = question.querySelector<HTMLElement>(".qtext");
    const answer = question.querySelector<HTMLElement>(".answer");
    if (!answer) return;

    const promptId = `qa-moodle-mcq-prompt-${questionIndex + 1}`;
    if (prompt && !prompt.id) prompt.id = promptId;
    answer.setAttribute("role", "radiogroup");
    if (prompt?.id) answer.setAttribute("aria-labelledby", prompt.id);

    const optionRows = Array.from(answer.querySelectorAll<HTMLElement>(":scope > div.r0, :scope > div.r1"));
    optionRows.forEach((row, optionIndex) => {
      const optionText = row.querySelector<HTMLElement>(".flex-fill");
      if (!optionText) return;

      const answerLetter = row.querySelector(".answernumber")?.textContent?.trim().replace(/\.$/, "") ||
        String.fromCharCode(97 + optionIndex);
      const inputId = `qa-moodle-mcq-${questionIndex + 1}-${optionIndex + 1}`;
      const input = document.createElement("input");
      input.type = "radio";
      input.name = `qa-moodle-mcq-${questionIndex + 1}`;
      input.id = inputId;
      input.value = answerLetter.toUpperCase();
      input.className = "qa-moodle-mcq-radio";
      input.setAttribute("aria-label", `${answerLetter}. ${optionText.textContent?.trim() || ""}`);

      const label = document.createElement("label");
      label.htmlFor = inputId;
      label.className = optionText.className;
      while (optionText.firstChild) label.appendChild(optionText.firstChild);
      optionText.replaceWith(label);
      row.classList.add("qa-moodle-mcq-option");
      row.insertBefore(input, label);

      input.addEventListener("change", () => {
        answer.querySelectorAll<HTMLInputElement>(`input[name="${input.name}"]`).forEach((radio) => {
          radio.closest<HTMLElement>(".qa-moodle-mcq-option")?.classList.toggle("is-selected", radio.checked);
        });
      });
    });
  });
}

function moodleDragAndDropMarkup(questionNumber: number): string {
  return `
    <div class="qa-block">
      <h3>Pregunta ${questionNumber} — Drag and Drop</h3>
      <p class="qa-tip">Arrastra una ficha o selecciona una ficha a un espacio faltante.</p>
      <div class="que ddwtos">
        <div class="info"><h3 class="no">Pregunta <span class="qno">${questionNumber}</span></h3></div>
        <div class="qtext">Un <button type="button" class="place1 drop group1" aria-label="Hueco 1"></button>
          dirige el tráfico entre redes y un <button type="button" class="place2 drop group1" aria-label="Hueco 2"></button>
          conecta dispositivos dentro de una red local.</div>
        <div class="answercontainer">
          <span class="draghome choice1 group1 dragplaceholder" hidden>router</span>
          <button type="button" class="draghome choice1 group1 unplaced" draggable="true" aria-pressed="false">router</button>
          <span class="draghome choice2 group1 dragplaceholder" hidden>switch</span>
          <button type="button" class="draghome choice2 group1 unplaced" draggable="true" aria-pressed="false">switch</button>
          <span class="draghome choice3 group1 dragplaceholder" hidden>módem</span>
          <button type="button" class="draghome choice3 group1 unplaced" draggable="true" aria-pressed="false">módem</button>
        </div>
      </div>
    </div>`;
}

function enableQADragAndDrop(target: HTMLElement): void {
  for (const question of target.querySelectorAll(".que.ddwtos")) {
    const tiles = Array.from(question.querySelectorAll<HTMLButtonElement>("button.draghome"));
    let selected: HTMLButtonElement | undefined;
    const select = (tile?: HTMLButtonElement) => {
      selected = tile;
      tiles.forEach((item) => item.setAttribute("aria-pressed", String(item === tile)));
    };
    for (const tile of tiles) {
      tile.addEventListener("click", () => select(selected === tile ? undefined : tile));
      tile.addEventListener("dragstart", (event) => {
        select(tile);
        event.dataTransfer?.setData("text/plain", tile.textContent ?? "");
      });
      tile.addEventListener("dragend", () => select());
    }
    for (const drop of question.querySelectorAll<HTMLButtonElement>("button.drop")) {
      const label = drop.getAttribute("aria-label");
      const place = () => {
        if (!selected) return;
        const text = selected.textContent ?? "";
        drop.textContent = text;
        drop.setAttribute("aria-label", `${label}: ${text}`);
        select();
      };
      drop.addEventListener("click", place);
      drop.addEventListener("dragover", (event) => { if (selected) event.preventDefault(); });
      drop.addEventListener("drop", (event) => { event.preventDefault(); place(); });
    }
  }
}

function injectMoodleQuiz(target: HTMLElement): void {
  target.innerHTML = `
    <div class="qa-quiz-header">
      <span class="qa-quiz-platform">🟣 Moodle — Quiz Real</span>
      <div class="qa-quiz-nav">
        <button class="qa-sandbox-nav-btn" id="qa-nav-prev" disabled>← Anterior</button>
        <span class="qa-quiz-progress">Pregunta 1 de 7</span>
        <button class="qa-sandbox-nav-btn" id="qa-nav-next">Siguiente →</button>
      </div>
    </div>
    <p class="qa-tip">La detección se actualiza automáticamente al navegar.</p>

    <div class="qa-slide" data-slide="0">
      <div class="qa-block">
        <h3>Pregunta 1 — Opción múltiple (MCQ)</h3>
        <div class="que multichoice">
          <div class="info"><h3 class="no">Pregunta <span class="qno">1</span></h3></div>
          <div class="qtext">¿Qué protocolo utiliza el puerto 443 por defecto?</div>
          <div class="answer">
            <div class="r0"><span class="answernumber">a.</span><div class="flex-fill">HTTP</div></div>
            <div class="r1"><span class="answernumber">b.</span><div class="flex-fill">HTTPS</div></div>
            <div class="r0"><span class="answernumber">c.</span><div class="flex-fill">FTP</div></div>
            <div class="r1"><span class="answernumber">d.</span><div class="flex-fill">Telnet</div></div>
          </div>
        </div>
      </div>
    </div>

    <div class="qa-slide" data-slide="1" style="display:none">
      <div class="qa-block">
        <h3>Pregunta 2 — Verdadero/Falso</h3>
        <div class="que truefalse">
          <div class="info"><h3 class="no">Pregunta <span class="qno">2</span></h3></div>
          <div class="qtext">La entropía representa la tendencia natural de un sistema a desorganizarse.</div>
          <div class="answer">
            <div class="r0">
              <input type="radio" name="qa_tf" value="1" id="qa_tf_true" />
              <label for="qa_tf_true" class="ms-1">Verdadero</label>
            </div>
            <div class="r1">
              <input type="radio" name="qa_tf" value="0" id="qa_tf_false" />
              <label for="qa_tf_false" class="ms-1">Falso</label>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div class="qa-slide" data-slide="2" style="display:none">
      <div class="qa-block">
        <h3>Pregunta 3 — Relacionar (Match)</h3>
        <div class="que match">
          <div class="info"><h3 class="no">Pregunta <span class="qno">3</span></h3></div>
          <div class="content">
            <div class="formulation clearfix">
              <div class="qtext">Relaciona cada capa del modelo OSI con su función principal.</div>
              <div class="ablock">
                <table class="answer">
                  <tbody>
                    <tr class="r0">
                      <td class="text">Enrutamiento lógico de paquetes</td>
                      <td class="control">
                        <select>
                          <option value="0">Elegir...</option>
                          <option value="1">Capa Física</option>
                          <option value="2">Capa de Red</option>
                          <option value="3">Capa de Transporte</option>
                        </select>
                      </td>
                    </tr>
                    <tr class="r1">
                      <td class="text">Transmisión de bits por el medio físico</td>
                      <td class="control">
                        <select>
                          <option value="0">Elegir...</option>
                          <option value="1">Capa Física</option>
                          <option value="2">Capa de Red</option>
                          <option value="3">Capa de Transporte</option>
                        </select>
                      </td>
                    </tr>
                    <tr class="r0">
                      <td class="text">Control de flujo y segmentación extremo a extremo</td>
                      <td class="control">
                        <select>
                          <option value="0">Elegir...</option>
                          <option value="1">Capa Física</option>
                          <option value="2">Capa de Red</option>
                          <option value="3">Capa de Transporte</option>
                        </select>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div class="qa-slide" data-slide="3" style="display:none">
      <div class="qa-block">
        <h3>Pregunta 4 — Respuesta corta (Short Answer)</h3>
        <div class="que shortanswer">
          <div class="info"><h3 class="no">Pregunta <span class="qno">4</span></h3></div>
          <div class="content">
            <div class="formulation clearfix">
              <div class="qtext">¿Cuál es el nombre completo del protocolo cuyas siglas son HTTP?</div>
              <div class="ablock">
                <label for="qa_sa_input">Respuesta:</label>
                <input type="text" id="qa_sa_input" class="form-control d-inline" size="30" placeholder="Escribe tu respuesta..." />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div class="qa-slide" data-slide="4" style="display:none">
      <div class="qa-block">
        <h3>Pregunta 5 — Numérica (Numerical)</h3>
        <div class="que numerical">
          <div class="info"><h3 class="no">Pregunta <span class="qno">5</span></h3></div>
          <div class="content">
            <div class="formulation clearfix">
              <div class="qtext">¿Cuántos bits componen una dirección IPv4?</div>
              <div class="ablock">
                <label for="qa_num_input">Respuesta:</label>
                <input type="text" id="qa_num_input" class="form-control d-inline" size="10" placeholder="Número..." />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div class="qa-slide" data-slide="5" style="display:none">
      <div class="qa-block">
        <h3>Pregunta 6 — Seleccionar palabras que faltan (Gap Select)</h3>
        <div class="que gapselect">
          <div class="info"><h3 class="no">Pregunta <span class="qno">6</span></h3></div>
          <div class="content">
            <div class="formulation clearfix">
              <div class="qtext">El protocolo
                <select name="resp_1">
                  <option value="0">Elegir...</option>
                  <option value="1">HTTP</option>
                  <option value="2">FTP</option>
                  <option value="3">SMTP</option>
                </select>
                utiliza el puerto
                <select name="resp_2">
                  <option value="0">Elegir...</option>
                  <option value="1">80</option>
                  <option value="2">21</option>
                  <option value="3">25</option>
                </select>
                para tráfico no cifrado, mientras que
                <select name="resp_3">
                  <option value="0">Elegir...</option>
                  <option value="1">HTTPS</option>
                  <option value="2">SFTP</option>
                  <option value="3">SMTPS</option>
                </select>
                utiliza el puerto
                <select name="resp_4">
                  <option value="0">Elegir...</option>
                  <option value="1">443</option>
                  <option value="2">22</option>
                  <option value="3">465</option>
                </select>
                para comunicaciones seguras.
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
    <div class="qa-slide" data-slide="6" style="display:none">
      ${moodleDragAndDropMarkup(7)}
    </div>
  `;

  attachQANavigation(target);
}

function injectQAScenario(scenario: QAScenarioType): void {

  const styleId = "study-assist-qa-sandbox-style";
  let style = document.getElementById(styleId) as HTMLStyleElement | null;
  if (!style) {
    style = document.createElement("style");
    style.id = styleId;
    document.head.appendChild(style);
  }
  // Always refresh the styles so changes apply even if the tag already exists.
  style.textContent = `
      /* Keep test controls opaque if scenario markup adds opacity styles. */
      #study-assist-qa-sandbox,
      #study-assist-qa-sandbox div { opacity: 1; }
      #study-assist-qa-sandbox {
        position: relative;
        z-index: 9997;
        margin: 18px 0;
        padding: 16px;
        border: 1px solid #dbe4f0;
        border-radius: 16px;
        background: #fff;
        box-shadow: 0 12px 32px rgba(15, 23, 42, 0.08);
        font-family: Arial, sans-serif;
      }
      #study-assist-qa-sandbox .qa-meta { margin: 0 0 12px; color: #334155; font-size: 13px; }
      #study-assist-qa-sandbox .qa-block { margin-top: 10px; }
      #study-assist-qa-sandbox .qa-question-title { font-weight: 700; margin: 10px 0; }
      #study-assist-qa-sandbox .qa-tip { color: #475569; font-size: 13px; margin-bottom: 8px; }
      #study-assist-qa-sandbox .que {
        border: 1px solid #e2e8f0;
        border-radius: 10px;
        padding: 12px;
        background: white;
      }
      #study-assist-qa-sandbox .qtext { margin: 8px 0; color: #111827; }
      #study-assist-qa-sandbox .answer .r0,
      #study-assist-qa-sandbox .answer .r1 {
        margin: 6px 0;
        display: flex;
        align-items: center;
        gap: 8px;
      }
      #study-assist-qa-sandbox .qa-quiz-header {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 10px;
        margin-bottom: 12px;
        padding-bottom: 10px;
        border-bottom: 1px solid #cbd5e1;
      }
      #study-assist-qa-sandbox .qa-quiz-platform {
        font-weight: 700;
        color: #1d4ed8;
        font-size: 15px;
        flex: 1;
      }
      #study-assist-qa-sandbox .qa-quiz-nav {
        display: flex;
        align-items: center;
        gap: 8px;
      }
      #study-assist-qa-sandbox .qa-quiz-progress {
        font-size: 13px;
        color: #334155;
        min-width: 80px;
        text-align: center;
      }
      #study-assist-qa-sandbox .qa-sandbox-nav-btn {
        padding: 4px 10px;
        font-size: 13px;
        background: #3b82f6;
        color: white;
        border: none;
        border-radius: 6px;
        cursor: pointer;
      }
      #study-assist-qa-sandbox .qa-sandbox-nav-btn:disabled {
        background: #94a3b8;
        cursor: default;
      }
      #study-assist-qa-sandbox table.answer {
        width: 100%;
        border-collapse: collapse;
      }
      #study-assist-qa-sandbox table.answer td {
        padding: 8px;
        border: 1px solid #e2e8f0;
        vertical-align: middle;
      }
      #study-assist-qa-sandbox table.answer td.control select {
        padding: 4px 6px;
        border: 1px solid #cbd5e1;
        border-radius: 6px;
        background: white;
        font-size: 13px;
      }
    `;

  const wrapper = document.createElement("section");
  wrapper.id = "study-assist-qa-sandbox";
  document.querySelector(".qa-loading")?.remove();
  wrapper.innerHTML = state.settings.quickMode
    ? `<p class="qa-meta">SHIFT para analizar · ALT+W para re-detectar.</p>`
    : "";

  const content = document.createElement("div");
  wrapper.appendChild(content);

  if (scenario === "moodle-mcq") {
    content.innerHTML = `
      <div class="qa-block">
        <h3>Moodle Simulado — Opción múltiple</h3>
        <div class="que multichoice">
          <div class="info"><h3 class="no">Pregunta <span class="qno">1</span></h3></div>
          <div class="qtext">¿Qué protocolo utiliza el puerto 443 por defecto?</div>
          <div class="answer">
            <div class="r0"><span class="answernumber">a.</span><div class="flex-fill">HTTP</div></div>
            <div class="r1"><span class="answernumber">b.</span><div class="flex-fill">HTTPS</div></div>
            <div class="r0"><span class="answernumber">c.</span><div class="flex-fill">FTP</div></div>
            <div class="r1"><span class="answernumber">d.</span><div class="flex-fill">Telnet</div></div>
          </div>
        </div>
      </div>
    `;
  } else if (scenario === "moodle-truefalse") {
    content.innerHTML = `
      <div class="qa-block">
        <h3>Moodle Simulado — Verdadero/Falso</h3>
        <div class="que truefalse">
          <div class="info"><h3 class="no">Pregunta <span class="qno">1</span></h3></div>
          <div class="qtext">La entropía representa la tendencia natural de un sistema a desorganizarse.</div>
          <div class="answer">
            <div class="r0">
              <input type="radio" name="qa_tf" value="1" id="qa_tf_true" />
              <label for="qa_tf_true" class="ms-1">Verdadero</label>
            </div>
            <div class="r1">
              <input type="radio" name="qa_tf" value="0" id="qa_tf_false" />
              <label for="qa_tf_false" class="ms-1">Falso</label>
            </div>
          </div>
        </div>
      </div>
    `;
  } else if (scenario === "moodle-shortanswer") {
    injectMoodleShortAnswer(content);
  } else if (scenario === "moodle-numerical") {
    injectMoodleNumerical(content);
  } else if (scenario === "moodle-gapselect") {
    injectMoodleGapSelect(content);
  } else if (scenario === "moodle-drag-and-drop") {
    content.innerHTML = moodleDragAndDropMarkup(1);
  } else if (scenario === "netacad-mcq") {
    injectNetAcadMcq(content);
  } else if (scenario === "moodle-match") {
    injectMoodleMatch(content);
  } else if (scenario === "netacad-quiz") {
    injectNetAcadQuiz(content);
  } else if (scenario === "moodle-quiz") {
    injectMoodleQuiz(content);
  } else if (scenario === "moodle-multi") {
    injectMoodleMulti(content);
  } else {
    injectNetAcadMatching(content);
  }

  if (["moodle-mcq", "moodle-quiz", "moodle-multi"].includes(scenario)) {
    makeMoodleMcqOptionsSelectable(content);
  }

  if (scenario === "moodle-drag-and-drop" || scenario === "moodle-quiz") {
    enableQADragAndDrop(content);
  }

  (document.getElementById("qa-root") ?? document.body).appendChild(wrapper);
}

async function runQAPreview(): Promise<number> {
  const result = await detectQuestionsOnPage();
  if (result?.found) {
    highlightDetectedQuestions(analyzeQuestionWithCallbacks);
  }
  return result?.count ?? 0;
}

// ============================================
// Message Listener
// ============================================
interface ContentMessage {
  type: string;
  settings?: Partial<Settings>;
  result?: string;
  question?: DetectedQuestion;
  scenario?: QAScenarioType;
  fullMode?: boolean;
}

chrome.runtime.onMessage.addListener(
  (
    message: ContentMessage,
    _sender: chrome.runtime.MessageSender,
    sendResponse: (response: { success: boolean; error?: string }) => void
  ): boolean => {
    switch (message.type) {
      case "DOMAIN_SETTINGS_CHANGED":
        (async () => {
          if (await checkDomainAllowed()) {
            if (!state.isActive) await initialize();
          } else {
            state.isActive = false;
            cancelCurrentRequest();
            state.contentObserver?.disconnect();
            state.contentObserver = null;
            if (state.questionChangeInterval) clearInterval(state.questionChangeInterval);
            state.questionChangeInterval = null;
            clearAllHighlights();
            hideOverlay();
            document.getElementById("study-assist-quick-container")?.remove();
          }
          sendResponse({ success: true });
        })();
        return true;
      case "SETTINGS_CHANGED":
        if (!state.isDomainAllowed) {
          sendResponse({ success: false, error: "Domain not allowed" });
          break;
        }
        const oldQuickMode = state.settings.quickMode;
        state.settings = { ...state.settings, ...message.settings } as Settings;

        if (oldQuickMode !== state.settings.quickMode) {
          if (state.settings.quickMode) {
            initKeyboardHandlers();
          }
          initOverlayContainer();
        }

        if (state.settings.highlightQuestions && state.isActive) {
          highlightDetectedQuestions(analyzeQuestionWithCallbacks);
        } else {
          clearAllHighlights();
        }
        sendResponse({ success: true });
        break;

      case "ANALYZE_PAGE":
        if (!state.isDomainAllowed) {
          sendResponse({ success: false, error: "Domain not allowed" });
          break;
        }
        if (state.isActive) {
          // Run full page detection (refreshes state.detectedQuestions, updates highlights)
          // then open the overlay showing the currently visible question so the user
          // can read it and trigger the AI analysis — this is the non-quick mode flow.
          (async () => {
            await runDetection();
            await showQuestionsSummaryWithCallbacks();
          })();
        }
        sendResponse({ success: true });
        break;

      case "CLEAR_RESULTS":
        clearAllHighlights();
        hideOverlay();
        state.detectedQuestions = [];
        sendResponse({ success: true });
        break;

      case "FORCE_STATE_RESET":
        // Reset all processing locks without clearing UI or history
        state.isRequestInProgress = false;
        state.hasValidAnswer = false;
        state.skipPrimary = false;
        state.requestCancelled = false;
        state.pendingQuestionChange = null;
        if (state.slowConnectionTimer) {
          clearTimeout(state.slowConnectionTimer);
          state.slowConnectionTimer = null;
        }
        log("[Study Assist] Force state reset complete");
        sendResponse({ success: true });
        break;

      case "ANALYSIS_RESULT":
        if (message.result && message.question) {
          displayAnalysisResult(
            message.result,
            message.question,
            showQuestionsSummaryWithCallbacks
          );
        }
        sendResponse({ success: true });
        break;

      case "QA_INJECT_SCENARIO":
        (async () => {
          try {
            const scenario = message.scenario ?? "moodle-truefalse";
            const fullMode = message.fullMode === true;
            // Allow QA usage even if current domain is not in allowlist
            state.isDomainAllowed = true;
            state.isActive = true;
            // Full mode uses the overlay (streaming); quick mode uses the button.
            state.settings.quickMode = !fullMode;
            state.settings.highlightQuestions = true;

            injectQAScenario(scenario);

            initKeyboardHandlers();
            initOverlayContainer();
            const detectedCount = await runQAPreview();

            // Full mode: open the summary so a click runs the streaming path.
            if (fullMode) {
              await showQuestionsSummaryWithCallbacks();
            }

            log("[Study Assist] QA preview detected questions:", detectedCount);
            sendResponse({ success: true });
          } catch (error) {
            sendResponse({ success: false, error: (error as Error).message });
          }
        })();
        return true;

      case "QA_CLEAR_SCENARIO":
        clearQASandbox();
        clearAllHighlights();
        hideOverlay();
        resetQuickAnswer();
        state.detectedQuestions = [];
        sendResponse({ success: true });
        break;
    }

    return true; // Keep the message channel open for async response
  }
);

// ============================================
// Start
// ============================================

// Re-detect when QA quiz navigation changes the visible question
window.addEventListener("study-assist-navigate", () => {
  if (state.isActive && state.isDomainAllowed) {
    runDetection();
  }
});

initialize();

export const __testOnlyQA = {
  injectMoodleMulti,
  injectQAScenario,
};
