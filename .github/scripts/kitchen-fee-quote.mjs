const SYMBOLS = new Set([
  "ETH",
  "BNB",
  "POL",
  "MON",
  "S",
  "HYPE",
  "USDC",
  "XPL",
  "CELO",
  "SOL",
]);

function decimal(value) {
  if (
    typeof value !== "string" ||
    !/^(0|[1-9]\d{0,29})(\.\d{1,18})?$/.test(value)
  ) {
    throw new Error(
      "amount must be a non-negative decimal (at most 18 decimal places)",
    );
  }
  const [whole, fraction = ""] = value.split(".");

  return {
    numerator: BigInt(whole + fraction),
    denominator: 10n ** BigInt(fraction.length),
  };
}

// A chain's gas token, for pricing a fee against a market. `native` is null on a chain with NO native
// token (tempo-*): no market quotes a price for one, so this refuses rather than guessing — `?? "SOL"`
// reads correctly for Solana and would silently price a gas-tokenless EVM chain in SOL. Only a
// nonzero fee reaches here; a zero fee is zero at every price and never asks for one.
export function nativeSymbol(name, chain, family) {
  if (family === "svm") {
    return "SOL";
  }
  if (chain.native === null) {
    throw new Error(
      `${name} has no native token, so its fee cannot be priced from a market quote — set it by hand`,
    );
  }

  return chain.native;
}

export function nativeFee(usd, price, decimals) {
  const amount = decimal(usd);
  const rate = decimal(price);
  if (rate.numerator === 0n)
    throw new Error("native-token USD price must be positive");
  if (![9, 18].includes(decimals))
    throw new Error("unsupported native precision");
  const numerator =
    amount.numerator * rate.denominator * 10n ** BigInt(decimals);
  const denominator = amount.denominator * rate.numerator;
  const fee = (numerator + denominator - 1n) / denominator;
  if (fee >= 1n << (decimals === 9 ? 64n : 256n))
    throw new Error("native fee overflows the Kitchen fee type");

  return fee;
}

export async function quoteFee({ usd, symbol, decimals, request = fetch }) {
  decimal(usd);
  if (!SYMBOLS.has(symbol)) throw new Error("unsupported native token");
  const source = `https://api.coinbase.com/v2/prices/${symbol}-USD/spot`;
  const response = await request(source, {
    signal: AbortSignal.timeout(15_000),
    cache: "no-store",
  });
  if (!response.ok)
    throw new Error(`USD price request failed (${response.status})`);
  const { data } = await response.json();
  if (data?.base !== symbol || data?.currency !== "USD")
    throw new Error("USD price currency mismatch");

  return {
    usd,
    symbol,
    decimals,
    priceUsd: data.amount,
    source,
    quotedAt: new Date().toISOString(),
    fee: nativeFee(usd, data.amount, decimals).toString(),
  };
}

// The fee a chain is to charge, priced only when pricing it means anything. A zero fee is zero at
// every price, so no market is consulted and the report carries no quote — and that is the only fee a
// chain with no native token can charge, so the zero case is decided BEFORE the symbol is resolved.
// Deciding it inside `nativeSymbol` instead would refuse the one fee such a chain can take.
export async function feeQuote({ usd, name, chain, family, decimals, request = fetch }) {
  if (nativeFee(usd, "1", decimals) === 0n) {
    return { usd, decimals, fee: "0", quotedAt: new Date().toISOString() };
  }

  return quoteFee({ usd, symbol: nativeSymbol(name, chain, family), decimals, request });
}

export function assertFreshQuote(quote) {
  const age = Date.now() - Date.parse(quote.quotedAt);
  if (!Number.isFinite(age) || age < 0 || age > 300_000)
    throw new Error("price quote expired; rerun to obtain a new quote");
}
