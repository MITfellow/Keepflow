/**
 * Re-export shim: the contract now lives in @agentstore/contracts
 * (single source for web + api). Existing "@/lib/api/contract"
 * imports keep working unchanged.
 */
export * from "@agentstore/contracts";
