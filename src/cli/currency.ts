// ISO 4217 List One, published by the maintenance agency (SIX).
// https://www.six-group.com/dam/download/financial-information/data-center/iso-currrency/lists/list-one.xml
const currenciesByExponent = {
  0: "BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF",
  2: `AED AFN ALL AMD AOA ARS AUD AWG AZN BAM BBD BDT BMD BND BOB BOV BRL BSD BTN BWP BYN BZD
    CAD CDF CHE CHF CHW CNY COP COU CRC CUP CVE CZK DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP
    GEL GHS GIP GMD GTQ GYD HKD HNL HTG HUF IDR ILS INR IRR JMD KES KGS KHR KPW KYD KZT LAK
    LBP LKR LRD LSL MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MXV MYR MZN NAD NGN NIO
    NOK NPR NZD PAB PEN PGK PHP PKR PLN QAR RON RSD RUB SAR SBD SCR SDG SEK SGD SHP SLE SOS
    SRD SSP STN SVC SYP SZL THB TJS TMT TOP TRY TTD TWD TZS UAH USD USN UYU UZS VED VES WST
    XAD XCD XCG YER ZAR ZMW ZWG`,
  3: "BHD IQD JOD KWD LYD OMR TND",
  4: "CLF UYW",
};
const exponents = new Map(
  Object.entries(currenciesByExponent).flatMap(([exponent, codes]) =>
    codes.split(/\s+/).map((code) => [code, Number(exponent)] as const),
  ),
);

export function toMinorUnits(amount: string, currency: string | undefined) {
  const exponent = currency === undefined ? undefined : exponents.get(currency);
  if (exponent === undefined) {
    throw new Error(
      "--amount requires a --currency with known ISO 4217 minor units. Use --amount-minor for other codes.",
    );
  }
  const parts = /^(\d+)(?:\.(\d+))?$/.exec(amount);
  if (!parts) throw new Error("--amount must be a positive decimal string.");
  const whole = parts[1] ?? "";
  const fraction = parts[2] ?? "";
  if (fraction.length > exponent) {
    throw new Error(
      `--amount allows at most ${exponent} decimal places for ${currency}.`,
    );
  }
  const digits = whole + fraction.padEnd(exponent, "0");
  return digits.replace(/^0+(?=\d)/, "");
}
