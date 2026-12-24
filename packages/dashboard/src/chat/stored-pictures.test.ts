import { expect, jest, test } from "bun:test";
import { Refused } from "../shell/plain-http.ts";
import { StoredPictures } from "./stored-pictures.ts";

const settled = () => Promise.resolve().then(() => Promise.resolve());

test("a picture that didn't come is asked for again after a wait, unless refused", async () => {
  jest.useFakeTimers();

  try {
    const pictures = new StoredPictures(() => undefined);
    let asked = 0;
    let answer = () => Promise.reject<Blob>(new Refused(500, "Broken."));

    const draw = (id = "a") =>
      pictures.address(id, () => {
        asked += 1;

        return answer();
      });

    expect(draw()).toBe("");
    await settled();

    // Its name, and no asking again for a redraw alone
    expect(draw()).toBeUndefined();
    expect(asked).toBe(1);

    jest.advanceTimersByTime(2_000);
    draw();
    await settled();
    expect(asked).toBe(2);

    // The wait has doubled
    jest.advanceTimersByTime(2_000);
    draw();
    expect(asked).toBe(2);

    answer = () => Promise.resolve(new Blob(["x"]));
    jest.advanceTimersByTime(2_000);
    expect(draw()).toBeUndefined();
    await settled();
    expect(draw()).toStartWith("blob:");

    answer = () => Promise.reject(new Refused(403, "No."));
    draw("b");
    await settled();
    jest.advanceTimersByTime(3_600_000);
    expect(draw("b")).toBeUndefined();
    expect(asked).toBe(4);

    pictures.clear();
  } finally {
    jest.useRealTimers();
  }
});
