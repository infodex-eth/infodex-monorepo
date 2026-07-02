// `bufferPickedFile` is the WebKit hardening seam: it must read the picked
// File's bytes eagerly and hand back a memory-backed File, so no later
// `arrayBuffer()` can hit a purged iOS file handle (see the helper's doc
// comment in `private-file-picker.tsx`).

import { describe, expect, it } from "vitest";

import { bufferPickedFile } from "./private-file-picker";

describe("bufferPickedFile", () => {
  it("returns a memory-backed File preserving bytes + name/type/lastModified", async () => {
    const original = new File([new Uint8Array([1, 2, 3, 4])], "secret.pdf", {
      type: "application/pdf",
      lastModified: 1_735_680_000_000,
    });

    const buffered = await bufferPickedFile(original);

    expect(buffered).not.toBe(original);
    expect(buffered.name).toBe("secret.pdf");
    expect(buffered.type).toBe("application/pdf");
    expect(buffered.lastModified).toBe(1_735_680_000_000);
    expect(Array.from(new Uint8Array(await buffered.arrayBuffer()))).toEqual([1, 2, 3, 4]);
  });

  it("propagates a stale-handle read failure (WebKit NotFoundError)", async () => {
    const stale = new File([new Uint8Array([9])], "gone.bin");
    // Simulate iOS invalidating the backing store between pick and read.
    stale.arrayBuffer = () =>
      Promise.reject(
        Object.assign(new Error("The object can not be found here."), { name: "NotFoundError" }),
      );

    await expect(bufferPickedFile(stale)).rejects.toThrow(/object can not be found/);
  });
});
