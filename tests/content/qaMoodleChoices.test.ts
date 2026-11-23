import { beforeEach, describe, expect, it } from "vitest";

const { __testOnlyQA } = await import("../../src/content/content.js");
const { detectMoodleQuestions, detectMoodleQuestion, detectVisibleQuestions } = await import("../../src/content/modules/detection.js");
const { isQAPageUrl } = await import("../../src/background/modules/security.js");
const { state } = await import("../../src/content/modules/state.js");

describe("QA Moodle multiple-choice interactions", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    state.detectedQuestions = [];
    state.isActive = true;
    state.isDomainAllowed = true;
    state.settings.quickMode = true;
  });

  it.each([
    ["moodle-mcq", 1],
    ["moodle-quiz", 1],
    ["moodle-multi", 2],
  ] as const)("adds labeled single-choice controls to %s without changing detection", async (scenario, expectedQuestions) => {
    __testOnlyQA.injectQAScenario(scenario);

    const questions = Array.from(document.querySelectorAll<HTMLElement>("#study-assist-qa-sandbox .que.multichoice"));
    expect(questions).toHaveLength(expectedQuestions);
    for (const [index, question] of questions.entries()) {
      const radios = Array.from(question.querySelectorAll<HTMLInputElement>("input[type=radio]"));
      expect(radios.length).toBeGreaterThanOrEqual(2);
      expect(new Set(radios.map((radio) => radio.name)).size).toBe(1);
      expect(question.querySelector(".answer")?.getAttribute("role")).toBe("radiogroup");
      expect(question.querySelector(".answer")?.getAttribute("aria-labelledby")).toBeTruthy();
      expect(radios.every((radio) => radio.labels?.length === 1)).toBe(true);
      expect(new Set(radios.map((radio) => radio.id)).size).toBe(radios.length);
      expect(questions[index].querySelectorAll(".answernumber")).toHaveLength(radios.length);
    }

    await detectMoodleQuestions();
    const detectedMcq = state.detectedQuestions.filter((question) => question.type === "multiple-choice");
    expect(detectedMcq).toHaveLength(expectedQuestions);
    expect(detectedMcq[0].options.map((option) => option.text)).toEqual(
      scenario === "moodle-mcq" || scenario === "moodle-quiz"
        ? ["HTTP", "HTTPS", "FTP", "Telnet"]
        : ["Base de datos", "Seguridad Informatica", "Derecho Informatico", "Auditoria Informatica"],
    );
    if (scenario === "moodle-multi") {
      expect(detectedMcq[1].options.map((option) => option.text)).toEqual([
        "Verificar", "Hacer", "Actuar", "Planificar",
      ]);
    }
  });

  it("keeps groups independent and selection through quiz navigation without grading", () => {
    __testOnlyQA.injectQAScenario("moodle-quiz");
    const slides = document.querySelectorAll<HTMLElement>("#study-assist-qa-sandbox .qa-slide");
    const firstQuestion = slides[0].querySelector<HTMLElement>(".que.multichoice")!;
    const radios = firstQuestion.querySelectorAll<HTMLInputElement>("input[type=radio]");
    radios[1].focus();
    expect(document.activeElement).toBe(radios[1]);
    radios[1].click();
    expect(radios[1].checked).toBe(true);
    expect(radios[1].closest(".qa-moodle-mcq-option")?.classList.contains("is-selected")).toBe(true);

    document.querySelector<HTMLButtonElement>("#qa-nav-next")!.click();
    expect(slides[0].style.display).toBe("none");
    expect(radios[1].checked).toBe(true);
    document.querySelector<HTMLButtonElement>("#qa-nav-prev")!.click();
    expect(radios[1].checked).toBe(true);
    expect(document.querySelector("#study-assist-qa-sandbox .qa-feedback")).toBeNull();
  });

  it("accepts the standalone Drag and Drop scenario and keeps detection stable after placement", async () => {
    const url = `${chrome.runtime.getURL("qa/qa.html")}?scenario=moodle-drag-and-drop&fullMode=false`;
    expect(isQAPageUrl(url)).toBe(true);
    __testOnlyQA.injectQAScenario("moodle-drag-and-drop");
    const before = await detectMoodleQuestion();
    expect(before?.selectChoices).toEqual({ group1: ["router", "switch", "módem"] });
    const gaps = Array.from(document.querySelectorAll<HTMLButtonElement>("button.drop"));
    expect(gaps.map((gap) => gap.textContent)).toEqual(["", ""]);
    expect(gaps.map((gap) => gap.getAttribute("aria-label"))).toEqual(["Hueco 1", "Hueco 2"]);
    document.querySelector<HTMLButtonElement>("button.choice2")!.click();
    gaps[1].click();
    expect(gaps.map((gap) => gap.textContent)).toEqual(["", "switch"]);
    expect(gaps[1].getAttribute("aria-label")).toBe("Hueco 2: switch");
    expect(await detectMoodleQuestion()).toEqual(before);
  });

  it("lists Drag and Drop alongside existing Moodle quiz questions and detects the last slide when visible", async () => {
    __testOnlyQA.injectQAScenario("moodle-quiz");
    await detectMoodleQuestions();
    expect(state.detectedQuestions.map(({ questionNumber, type }) => [questionNumber, type])).toEqual([
      [1, "multiple-choice"], [2, "true-false"], [3, "matching"], [4, "short-answer"],
      [5, "numerical"], [6, "select-missing-words"], [7, "select-missing-words"],
    ]);
    const next = document.querySelector<HTMLButtonElement>("#qa-nav-next")!;
    for (let i = 0; i < 6; i++) next.click();
    expect(next.disabled).toBe(true);
    expect(document.querySelector(".qa-quiz-progress")?.textContent).toBe("Pregunta 7 de 7");
    const dragQuestion = document.querySelector(".que.ddwtos")!;
    dragQuestion.getBoundingClientRect = () => new DOMRect(0, 100, 250, 150);
    expect((await detectMoodleQuestion())?.questionNumber).toBe(7);
    expect((await detectVisibleQuestions()).map(({ questionNumber }) => questionNumber)).toEqual([7]);
  });

  it("allows one selection per question while preserving choices in other questions", () => {
    __testOnlyQA.injectQAScenario("moodle-multi");
    const questions = document.querySelectorAll<HTMLElement>("#study-assist-qa-sandbox .que.multichoice");
    const first = questions[0].querySelectorAll<HTMLInputElement>("input[type=radio]");
    const second = questions[1].querySelectorAll<HTMLInputElement>("input[type=radio]");

    first[0].click();
    second[1].click();
    expect(first[0].checked).toBe(true);
    expect(second[1].checked).toBe(true);
    first[2].click();
    expect(first[0].checked).toBe(false);
    expect(first[2].checked).toBe(true);
    expect(second[1].checked).toBe(true);
  });
});
