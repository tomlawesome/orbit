import { notes as v0_3_7 } from "./v0.3.7";
import { notes as v0_3_8 } from "./v0.3.8";
import { notes as v0_3_9 } from "./v0.3.9";
import { notes as v0_3_10 } from "./v0.3.10";
import { notes as v0_3_11 } from "./v0.3.11";
import { notes as v0_3_12 } from "./v0.3.12";
import { notes as v0_3_13 } from "./v0.3.13";
import { notes as v0_3_14 } from "./v0.3.14";
import { notes as v0_3_15 } from "./v0.3.15";

/** One bold lead and one sentence (#1618). Plain text: no HTML. */
export interface Bullet {
  lead: string;
  text: string;
}

/** What one release tells people, in two parts; an empty part shows nothing. */
export interface ReleaseNotes {
  version: string;
  forEveryone: Bullet[];
  forAdministrators: Bullet[];
}

/** Every release's notes. Each `vX.Y.Z.ts` file is listed here is part of the release step. */
export const releaseNotes: ReleaseNotes[] = [v0_3_7, v0_3_8, v0_3_9, v0_3_10, v0_3_11, v0_3_12, v0_3_13, v0_3_14, v0_3_15];
