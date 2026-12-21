import { expect, test } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchPyxis } from "./app-under-test";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";

test("the profile's year with no year saved is an empty field with its placeholder, and a step or a typed number saves it", async () => {
  test.setTimeout(90_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-profile-year-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    // Skipping setup lands on a page of its own, which would replace a route set before it.
    await fromChiediToExams(page);
    await page.evaluate(() => {
      window.location.hash = "#/settings/profile";
    });
    const year = page.getByRole("group", { name: "Anno" });
    const field = year.getByRole("textbox", { name: "Anno" });
    await expect(field).toBeEnabled();
    // Skipped setup saved no year: nothing is in the field, and what it shows is a placeholder, not a dash that reads
    // as a value.
    await expect(field).toHaveValue("");
    await expect(field).toHaveAttribute("placeholder", "es. 2");
    await expect(year.getByRole("button", { name: "Meno" })).toBeDisabled();

    await field.fill("3");
    await field.press("Enter");
    await expect(field).toHaveValue("3");
    await year.getByRole("button", { name: "Più" }).click();
    await expect(field).toHaveValue("4");
    // The field shows the new year before the save reaches core.
    await expect.poll(async () => (await page.evaluate(() => window.pyxis.invoke("profile.get", {})))?.year).toBe("4");
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
