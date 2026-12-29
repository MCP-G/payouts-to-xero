// The demo Worker: the engine wired to the made-up mapping next to it. Your own deployment is the same
// two lines with your own name and mapping, kept in your own private code.
import { createPayoutsWorker } from "../../worker";
import { DEMO_MAPPING } from "./mapping";

export default createPayoutsWorker({ name: "Demo payouts", mapping: DEMO_MAPPING });
