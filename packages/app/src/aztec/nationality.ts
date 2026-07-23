/**
 * Render a disclosed passport nationality (ISO 3166-1 alpha-3, e.g. "ESP") as a
 * flag + code badge ("🇪🇸 ESP"). The zkPassport country claim's `claim_value` is
 * the alpha-3 packed big-endian; `claimLabel` decodes it to the alpha-3 string,
 * then this turns it into the badge.
 *
 * Flag emoji are two Regional Indicator Symbols built from the alpha-2 code, so
 * we need alpha-3 → alpha-2 — there's no algorithmic mapping. This table is the
 * full ISO set, generated from `i18n-iso-countries` (a transitive dep of
 * `@zkpassport/utils`) and committed so the core bundle carries no extra dep:
 *   node -e 'const c=require("i18n-iso-countries"); ...'  // see git history
 */
const ALPHA3_TO_ALPHA2: Record<string, string> = {
  ABW:"AW", AFG:"AF", AGO:"AO", AIA:"AI", ALA:"AX", ALB:"AL", AND:"AD", ARE:"AE",
  ARG:"AR", ARM:"AM", ASM:"AS", ATA:"AQ", ATF:"TF", ATG:"AG", AUS:"AU", AUT:"AT",
  AZE:"AZ", BDI:"BI", BEL:"BE", BEN:"BJ", BES:"BQ", BFA:"BF", BGD:"BD", BGR:"BG",
  BHR:"BH", BHS:"BS", BIH:"BA", BLM:"BL", BLR:"BY", BLZ:"BZ", BMU:"BM", BOL:"BO",
  BRA:"BR", BRB:"BB", BRN:"BN", BTN:"BT", BVT:"BV", BWA:"BW", CAF:"CF", CAN:"CA",
  CCK:"CC", CHE:"CH", CHL:"CL", CHN:"CN", CIV:"CI", CMR:"CM", COD:"CD", COG:"CG",
  COK:"CK", COL:"CO", COM:"KM", CPV:"CV", CRI:"CR", CUB:"CU", CUW:"CW", CXR:"CX",
  CYM:"KY", CYP:"CY", CZE:"CZ", DEU:"DE", DJI:"DJ", DMA:"DM", DNK:"DK", DOM:"DO",
  DZA:"DZ", ECU:"EC", EGY:"EG", ERI:"ER", ESH:"EH", ESP:"ES", EST:"EE", ETH:"ET",
  FIN:"FI", FJI:"FJ", FLK:"FK", FRA:"FR", FRO:"FO", FSM:"FM", GAB:"GA", GBR:"GB",
  GEO:"GE", GGY:"GG", GHA:"GH", GIB:"GI", GIN:"GN", GLP:"GP", GMB:"GM", GNB:"GW",
  GNQ:"GQ", GRC:"GR", GRD:"GD", GRL:"GL", GTM:"GT", GUF:"GF", GUM:"GU", GUY:"GY",
  HKG:"HK", HMD:"HM", HND:"HN", HRV:"HR", HTI:"HT", HUN:"HU", IDN:"ID", IMN:"IM",
  IND:"IN", IOT:"IO", IRL:"IE", IRN:"IR", IRQ:"IQ", ISL:"IS", ISR:"IL", ITA:"IT",
  JAM:"JM", JEY:"JE", JOR:"JO", JPN:"JP", KAZ:"KZ", KEN:"KE", KGZ:"KG", KHM:"KH",
  KIR:"KI", KNA:"KN", KOR:"KR", KWT:"KW", LAO:"LA", LBN:"LB", LBR:"LR", LBY:"LY",
  LCA:"LC", LIE:"LI", LKA:"LK", LSO:"LS", LTU:"LT", LUX:"LU", LVA:"LV", MAC:"MO",
  MAF:"MF", MAR:"MA", MCO:"MC", MDA:"MD", MDG:"MG", MDV:"MV", MEX:"MX", MHL:"MH",
  MKD:"MK", MLI:"ML", MLT:"MT", MMR:"MM", MNE:"ME", MNG:"MN", MNP:"MP", MOZ:"MZ",
  MRT:"MR", MSR:"MS", MTQ:"MQ", MUS:"MU", MWI:"MW", MYS:"MY", MYT:"YT", NAM:"NA",
  NCL:"NC", NER:"NE", NFK:"NF", NGA:"NG", NIC:"NI", NIU:"NU", NLD:"NL", NOR:"NO",
  NPL:"NP", NRU:"NR", NZL:"NZ", OMN:"OM", PAK:"PK", PAN:"PA", PCN:"PN", PER:"PE",
  PHL:"PH", PLW:"PW", PNG:"PG", POL:"PL", PRI:"PR", PRK:"KP", PRT:"PT", PRY:"PY",
  PSE:"PS", PYF:"PF", QAT:"QA", REU:"RE", ROU:"RO", RUS:"RU", RWA:"RW", SAU:"SA",
  SDN:"SD", SEN:"SN", SGP:"SG", SGS:"GS", SHN:"SH", SJM:"SJ", SLB:"SB", SLE:"SL",
  SLV:"SV", SMR:"SM", SOM:"SO", SPM:"PM", SRB:"RS", SSD:"SS", STP:"ST", SUR:"SR",
  SVK:"SK", SVN:"SI", SWE:"SE", SWZ:"SZ", SXM:"SX", SYC:"SC", SYR:"SY", TCA:"TC",
  TCD:"TD", TGO:"TG", THA:"TH", TJK:"TJ", TKL:"TK", TKM:"TM", TLS:"TL", TON:"TO",
  TTO:"TT", TUN:"TN", TUR:"TR", TUV:"TV", TWN:"TW", TZA:"TZ", UGA:"UG", UKR:"UA",
  UMI:"UM", URY:"UY", USA:"US", UZB:"UZ", VAT:"VA", VCT:"VC", VEN:"VE", VGB:"VG",
  VIR:"VI", VNM:"VN", VUT:"VU", WLF:"WF", WSM:"WS", XKK:"XK", YEM:"YE", ZAF:"ZA",
  ZMB:"ZM", ZWE:"ZW",
};

/** Alpha-2 → 🇪🇸 (two Regional Indicator Symbols, U+1F1E6 + letter offset). */
function flagEmoji(alpha2: string): string {
  return String.fromCodePoint(
    ...[...alpha2].map((ch) => 0x1f1e6 + (ch.charCodeAt(0) - 65)),
  );
}

/** "ESP" → "🇪🇸 ESP". Unknown/non-ISO codes fall back to a pin + the raw code. */
export function nationalityBadge(alpha3: string): string {
  const alpha2 = ALPHA3_TO_ALPHA2[alpha3.toUpperCase()];
  return alpha2 ? `${flagEmoji(alpha2)} ${alpha3}` : `📍 ${alpha3}`;
}
