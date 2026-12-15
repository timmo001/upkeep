/**
 * The links drawer with no Plannotator Inbox connected: an Inbox thread link
 * says so rather than showing the framing notice or a blank tab. The checks
 * are `linksSuite`'s in `Links.system.ts`.
 */
import { linksSuite } from "./Links.system.ts";

export default linksSuite(true);
