import { createAddressAttempts } from "@/server/http/address-attempts";

/*
 * The server's one count of failed password sign-ins per address (ADR-0054
 * sections 4 and 5, #2173). In memory only.
 */
const SWEEP_MS = 10 * 60 * 1000;

export const signInAttempts = createAddressAttempts();

/* Forgets on time on a quiet install too. Never keeps the process alive. */
setInterval(() => signInAttempts.sweep(), SWEEP_MS).unref();
