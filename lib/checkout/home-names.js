// lib/checkout/home-names.js — E3 (owner decision 2026-11-28): the public name of each home, for the booking confirmation e-mail ("bcc-v3").
// A FIXED list, copied from the public listing feed on 2026-11-28, so that sending a confirmation never depends on Hostaway being
// reachable. If a home is renamed in Hostaway the e-mail keeps the name below until this list is updated. A listing that is not here
// gets the previous wording ("bcc-v2", no home line) rather than no e-mail. PURE data: no I/O.
export const HOME_NAMES = Object.freeze(new Map([
  [628346, "Casa Victoria - Villa C"],
  [628372, "Victoria House - Villa D"],
  [628373, "Casita Adelaide - Main House"],
  [628374, "Casita Adelaide - Upper Unit"],
  [628375, "Four Seasons - Unit #1"],
  [628376, "Casa Phemilia - Studio Guines"],
  [628377, "Victoria House - Villa A"],
  [628378, "Four Seasons - #2"],
  [628379, "Cuatro Estaciones - Unit #7"],
  [628380, "Four Seasons - Unit #11"],
  [628382, "Cuatro Estaciones - Unit #14"],
  [628383, "Cuatro Estaciones - Unit #S3"],
  [628384, "Cuatro Estaciones - Unit #S6"],
  [628385, "Cuatro Estaciones - Unit #S12"],
  [628386, "Private Pool! Casa Phemilia - V.Aquila"],
  [628388, "Phemilia House - Villa Mamaki"],
  [628389, "Casa Phemilia - Studio Rabbit"],
  [628390, "Hacienda 5 de Mayo - 1 Bedroom"],
  [628391, "Hacienda 5 de Mayo - Large Studio"],
  [628392, "Hacienda 5 de Mayo – Small Studio"],
  [628393, "Las Vueltas - Unit B (two-bedroom unit)"],
  [628394, "Las Vueltas - Unit B (1 bedroom)"],
  [628395, "Las Vueltas - Unit B (Studio)"],
  [628396, "Victoria View #201 - 2 Bedroom"],
  [628397, "Victoria View #201 - 1 bedroom"],
  [628398, "Vista Victoria - Unit 201 - Studio"],
  [628399, "Victoria View - #203"],
  [628400, "360 Views - Victoria View #301"],
]));
/** E3b: the pilot listing the TEST runner is confined to. It is never in the LIVE listing set, and it is named ONLY in test mode, so that a
 *  test booking exercises the same "bcc-v3" copy as a real one instead of falling back to "bcc-v2". */
export const TEST_HOME_NAMES = Object.freeze(new Map([[606998, "MiCasaDirect test home"]]));
/** homeNameOf(listingId) -> the home's public name, or null when the listing is not in the fixed list */
export const homeNameOf = (listingId) => (Number.isSafeInteger(listingId) && HOME_NAMES.has(listingId) ? HOME_NAMES.get(listingId) : null);
/** homeNameFor(mode, listingId): the launch homes in every mode; the test home in "test" mode only */
export const homeNameFor = (mode, listingId) => homeNameOf(listingId) ?? (mode === "test" && Number.isSafeInteger(listingId) && TEST_HOME_NAMES.has(listingId) ? TEST_HOME_NAMES.get(listingId) : null);
