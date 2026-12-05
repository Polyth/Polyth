// Azure Speech regions. Browser-safe data: the settings page may list them and
// the server accepts nothing else, because the region becomes part of the host
// that receives the key. The server's voice settings keep their own copy (the
// host does not depend on this package); `azureSpeech.test.ts` holds them equal.

/** Public-cloud regions, from the "Geographies" table of
 *  https://learn.microsoft.com/en-us/azure/ai-services/speech-service/regions
 *  (read 2026-11-29). Sovereign clouds use other hosts and are not offered. */
export const AZURE_SPEECH_REGIONS: readonly string[] = [
  "australiaeast", "brazilsouth", "canadacentral", "canadaeast", "centralindia",
  "centralus", "eastasia", "eastus", "eastus2", "francecentral",
  "germanywestcentral", "italynorth", "japaneast", "japanwest", "koreacentral",
  "northcentralus", "northeurope", "norwayeast", "qatarcentral", "southafricanorth",
  "southcentralus", "southeastasia", "swedencentral", "switzerlandnorth",
  "switzerlandwest", "uaenorth", "uksouth", "ukwest", "westcentralus", "westeurope",
  "westus", "westus2", "westus3",
];

const REGIONS = new Set(AZURE_SPEECH_REGIONS);

export const isAzureSpeechRegion = (value: unknown): value is string =>
  typeof value === "string" && REGIONS.has(value);
