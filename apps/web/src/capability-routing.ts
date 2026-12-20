import { CAPABILITY_CATALOG, WORKFLOW_IMPLEMENTATIONS, EXECUTION_BINDINGS, type CapabilityCatalogResponse } from "@acp/contract/workflows";

export type RoutingCatalog = CapabilityCatalogResponse;
export const LOCAL_ROUTING_CATALOG: RoutingCatalog = { categories: CAPABILITY_CATALOG, implementations: WORKFLOW_IMPLEMENTATIONS, execution_bindings: EXECUTION_BINDINGS };
