export interface SideChargesBreakdown {
  value_inr: number;
  brokerage_inr: number;
  stt_inr: number;
  stamp_duty_inr: number;
  exchange_sebi_ipft_inr: number;
  gst_inr: number;
  dp_charge_inr: number;
  total_inr: number;
}

export interface RoundTripChargesBreakdown {
  buy: SideChargesBreakdown;
  sell: SideChargesBreakdown;
  total_charges_inr: number;
}

const round2 = (n: number): number => Math.round((n + 1e-9) * 100) / 100;

// NSE equity delivery regulatory rates: NSE txn (0.00297%) + SEBI (0.0001%) + IPFT (0.0001%)
const REGULATORY_TXN_RATE = 0.0000297 + 0.000001 + 0.000001;
const STT_RATE = 0.001;
const STAMP_DUTY_BUY_RATE = 0.00015;
const GST_RATE = 0.18;

/**
 * Computes exact Zerodha CNC Equity Delivery buy-side charges and taxes.
 */
export function calculateZerodhaCncBuyCharges(buyValueInr: number): SideChargesBreakdown {
  if (buyValueInr <= 0) {
    return {
      value_inr: 0,
      brokerage_inr: 0,
      stt_inr: 0,
      stamp_duty_inr: 0,
      exchange_sebi_ipft_inr: 0,
      gst_inr: 0,
      dp_charge_inr: 0,
      total_inr: 0,
    };
  }
  const stt = round2(buyValueInr * STT_RATE);
  const stamp = round2(buyValueInr * STAMP_DUTY_BUY_RATE);
  const rawReg = buyValueInr * REGULATORY_TXN_RATE;
  const reg = round2(rawReg);
  const gst = round2(rawReg * GST_RATE);
  const total = round2(stt + stamp + reg + gst);
  return {
    value_inr: round2(buyValueInr),
    brokerage_inr: 0,
    stt_inr: stt,
    stamp_duty_inr: stamp,
    exchange_sebi_ipft_inr: reg,
    gst_inr: gst,
    dp_charge_inr: 0,
    total_inr: total,
  };
}

/**
 * Computes exact Zerodha CNC Equity Delivery sell-side charges, including CDSL/Zerodha DP fee
 * (₹18.88 incl. GST, or ₹4.13 micro-sell waiver when total sell value < ₹500).
 */
export function calculateZerodhaCncSellCharges(sellValueInr: number): SideChargesBreakdown {
  if (sellValueInr <= 0) {
    return {
      value_inr: 0,
      brokerage_inr: 0,
      stt_inr: 0,
      stamp_duty_inr: 0,
      exchange_sebi_ipft_inr: 0,
      gst_inr: 0,
      dp_charge_inr: 0,
      total_inr: 0,
    };
  }
  const stt = round2(sellValueInr * STT_RATE);
  const rawReg = sellValueInr * REGULATORY_TXN_RATE;
  const reg = round2(rawReg);
  const gst = round2(rawReg * GST_RATE);
  const dp = sellValueInr < 500 ? round2(3.5 * (1 + GST_RATE)) : round2((13.5 + 2.5) * (1 + GST_RATE));
  const total = round2(stt + reg + gst + dp);
  return {
    value_inr: round2(sellValueInr),
    brokerage_inr: 0,
    stt_inr: stt,
    stamp_duty_inr: 0,
    exchange_sebi_ipft_inr: reg,
    gst_inr: gst,
    dp_charge_inr: dp,
    total_inr: total,
  };
}

export function calculateZerodhaCncRoundTrip(
  buyValueInr: number,
  sellValueInr: number
): RoundTripChargesBreakdown {
  const buy = calculateZerodhaCncBuyCharges(buyValueInr);
  const sell = calculateZerodhaCncSellCharges(sellValueInr);
  return {
    buy,
    sell,
    total_charges_inr: round2(buy.total_inr + sell.total_inr),
  };
}
