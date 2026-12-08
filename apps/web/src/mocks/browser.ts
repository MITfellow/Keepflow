import { setupWorker } from "msw/browser";
import { handlers } from "./handlers";

/** Browser mock worker (brief §11). Started only in mock mode. */
export const worker = setupWorker(...handlers);
