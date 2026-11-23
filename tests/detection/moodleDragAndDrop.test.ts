import { beforeEach, describe, expect, it } from "vitest";
import {
  detectMoodleQuestion,
  detectMoodleQuestions,
  detectVisibleQuestions,
  frameHasQuizContent,
} from "../../src/content/modules/detection.js";
import { state } from "../../src/content/modules/state.js";

function bank(choices: string[], group = 1, placed = 0): string {
  return choices.map((text, i) => {
    const classes = `draghome choice${i + 1} group${group}`;
    return `<span class="${classes} dragplaceholder">${text}</span>` +
      (i + 1 === placed ? "" : `<span class="${classes} unplaced">${text}</span>`);
  }).join(" ");
}

function drop(place: number, group: number): string {
  return `<span class="place${place} drop group${group}">&nbsp;<span class="accesshide">Vacío ${place}</span></span>`;
}

describe("Moodle Drag and Drop detection", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    state.detectedQuestions = [];
  });

  it.each([
    [11, "El proceso inicia con la identificación de", "de la organización.", ["recursos", "necesidades", "presupuestos"], 0],
    [12, "La", "del software garantiza su uso legal.", ["instalación", " licencia", "actualización"], 0],
    [13, "El análisis de", "permite evaluar costos y beneficios.", ["rendimiento", "costo-beneficio", "inventario"], 3],
  ] as const)("extracts question %s without using or changing the current selection", async (number, left, right, choices, placed) => {
    document.body.innerHTML = `
      <div class="que ddwtos"><span class="qno">${number}</span>
        <div class="qtext"><b>${left} ${drop(1, 1)}${placed ? '<span class="draghome choice3 group1 placed inplace1">inventario</span>' : ""} ${right}</b></div>
        <div class="answercontainer">${bank([...choices], 1, placed)}</div>
        <input type="hidden" class="placeinput place1 group1" value="${placed}">
      </div>`;
    const original = document.body.innerHTML;
    expect(frameHasQuizContent()).toBe(true);
    const question = await detectMoodleQuestion();
    expect(question).toMatchObject({
      type: "select-missing-words", questionNumber: number, text: `${left} [[1]] ${right}`,
      selectGaps: [{ index: 1, groupId: "group1", leftContext: left, rightContext: right }],
      selectChoices: { group1: choices.map((choice) => choice.trim()) },
    });
    expect(await detectVisibleQuestions()).toEqual([question]);
    await detectMoodleQuestions();
    expect(state.detectedQuestions).toEqual([{ ...question, id: "moodle-q-0" }]);
    expect(document.body.innerHTML).toBe(original);
  });

  it("keeps group identities and choices with identical labels but different IDs", async () => {
    document.body.innerHTML = `<div class="que ddwtos">
      <div class="qtext">${drop(1, 2)} usa ${drop(2, 1)} y ${drop(3, 2)}.</div>
      <div class="answercontainer">${bank(["Ethernet", "Wi-Fi"])} ${bank(["router", "router", "switch"], 2)}</div>
    </div>`;
    const question = await detectMoodleQuestion();
    expect(question?.text).toBe("[[1]] usa [[2]] y [[3]].");
    expect(question?.selectGaps?.map(({ groupId }) => groupId)).toEqual(["group2", "group1", "group2"]);
    expect(question?.selectChoices).toEqual({ group1: ["Ethernet", "Wi-Fi"], group2: ["router", "router", "switch"] });
  });

  it("does not mix choices from a different group when a bank is missing", async () => {
    document.body.innerHTML = `<div class="que ddwtos">
      <div class="qtext">${drop(1, 2)}</div><div class="answercontainer">${bank(["Ethernet"])}</div>
    </div>`;
    expect(await detectMoodleQuestion()).toBeNull();
  });
});
