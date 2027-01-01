import { describe, expect, it } from "vitest";
import { bareSubscripts } from "./bare-subscripts";

/** The parts as one string, each subscript between `<` and `>`. */
const marked = (text: string) =>
  bareSubscripts(text)
    .map((part) => (typeof part === "string" ? part : `<${part.sub}>`))
    .join("");

describe("bareSubscripts", () => {
  it("finds the subscripts of a formula written without dollar signs", () => {
    expect(marked("Per chiarezza scrivi ΔU = nC_VΔT.")).toBe("Per chiarezza scrivi ΔU = nC<V>ΔT.");
    expect(marked("C_V e C_P, poi T_1, v_0, v_max e Q_in")).toBe("C<V> e C<P>, poi T<1>, v<0>, v<max> e Q<in>");
    expect(marked("mc_pΔT, μ_0 e ε_r")).toBe("mc<p>ΔT, μ<0> e ε<r>");
    expect(marked("x_{in} = x_1 + x_{1,2}")).toBe("x<in> = x<1> + x<1,2>");
    expect(marked("(C_V) e -n_1")).toBe("(C<V>) e -n<1>");
  });

  it("reads a slash or a minus between symbols as part of the formula", () => {
    expect(marked("γ = C_p/C_v e T_1-T_2")).toBe("γ = C<p>/C<v> e T<1>-T<2>");
    expect(marked("R_1/(R_1+R_2), nRT/V_m e ΔU/n-C_V")).toBe("R<1>/(R<1>+R<2>), nRT/V<m> e ΔU/n-C<V>");
    expect(marked("Vmax/K_m")).toBe("Vmax/K<m>");
  });

  it("leaves words, names, paths and addresses as they are", () => {
    for (const text of [
      "file_name",
      "snake_case_var e my_var",
      "e_mail, user_id, __init__ e _nota_",
      "a_b_c e 1_000",
      "C_V.txt, dati/x_1, C:\\x_1 e https://example.com/a_b",
      "versione-x_1 e x_1-test",
      "dati2/x_1, Cartella/x_1 e Lezione3/x_1",
      "@x_1 e #x_1",
      "/x_1, ~/x_1, (./x_1) e www.sito.it/a_b",
    ])
      expect(bareSubscripts(text)).toEqual([text]);
  });

  it("keeps a text with nothing to change whole", () => {
    expect(bareSubscripts("Risposta corretta.")).toEqual(["Risposta corretta."]);
    expect(bareSubscripts("")).toEqual([""]);
  });
});
