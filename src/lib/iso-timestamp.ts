import { z } from "zod";

export const isoTimestamp = z.iso.datetime({ offset: true }).transform((value) => new Date(value)).refine(
  (date) => date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999,
);
