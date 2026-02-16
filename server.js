require("dotenv").config();
const express = require("express");
const fetch = require("node-fetch");
const path = require("path");

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const RPC_URL = process.env.HELIUS_RPC || "https://api.mainnet-beta.solana.com";
const PORT = process.env.PORT || 3000;

// ─── Helpers ────────────────────────────────────────────────

async function rpcCall(method, params) {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const data = await res.json();
  if (data.error) throw new Error(data.error.message);
  return data.result;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Общие хедеры для GMGN (имитируем браузер)
const GMGN_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: "https://gmgn.ai/",
  Origin: "https://gmgn.ai",
};

// ─── Helius RPC: Баланс токена на кошельке ──────────────────

async function getTokenBalance(wallet, mint) {
  try {
    const result = await rpcCall("getTokenAccountsByOwner", [
      wallet,
      { mint },
      { encoding: "jsonParsed" },
    ]);
    if (!result.value || result.value.length === 0) return 0;
    let total = 0;
    for (const acc of result.value) {
      total += parseFloat(acc.account.data.parsed.info.tokenAmount.uiAmount || 0);
    }
    return total;
  } catch (err) {
    console.error(`  ⚠️ [Balance] ${wallet.slice(0, 6)}: ${err.message}`);
    return 0;
  }
}

// ─── Helius RPC: Total Supply ───────────────────────────────

async function getTotalSupply(mint) {
  try {
    const result = await rpcCall("getTokenSupply", [mint]);
    return parseFloat(result.value.uiAmount || 0);
  } catch (err) {
    console.error(`  ⚠️ [Supply]: ${err.message}`);
    return 0;
  }
}

// ─── GMGN: PnL данные (3 метода с fallback) ────────────────

async function getGmgnPnL(wallet, mint) {
  // ── Метод 1: wallet + token напрямую
  try {
    const url = `https://gmgn.ai/api/v1/token_wallet_info/sol/${mint}?wallet=${wallet}`;
    const res = await fetch(url, { headers: GMGN_HEADERS, timeout: 10000 });
    if (res.ok) {
      const data = await res.json();
      if (data?.data) {
        const d = data.data;
        const bought = parseFloat(d.buy_cost_sol || d.total_cost || 0);
        const sold = parseFloat(d.sell_revenue_sol || d.total_revenue || 0);
        const pnl = parseFloat(d.pnl_sol || d.realized_pnl || d.pnl || 0);
        if (bought > 0 || sold > 0) {
          return { bought_sol: bought, sold_sol: sold, pnl, source: "token-wallet" };
        }
      }
    }
  } catch (_) {}

  // ── Метод 2: все holdings кошелька → ищем нужный токен
  try {
    const url = `https://gmgn.ai/defi/quotation/v1/wallet/sol/holdings/${wallet}?limit=200&orderby=last_active_timestamp&direction=desc`;
    const res = await fetch(url, { headers: GMGN_HEADERS, timeout: 10000 });
    if (res.ok) {
      const data = await res.json();
      const holdings = data?.data?.holdings || [];
      const token = holdings.find(
        (h) => (h.address || h.token_address || "").toLowerCase() === mint.toLowerCase()
      );
      if (token) {
        return {
          bought_sol: parseFloat(token.total_cost || token.buy_cost || 0),
          sold_sol: parseFloat(token.total_revenue || token.sell_revenue || 0),
          pnl: parseFloat(token.pnl || token.realized_pnl || 0),
          source: "holdings",
        };
      }
    }
  } catch (_) {}

  // ── Метод 3: wallet activity → суммируем buy/sell
  try {
    const url = `https://gmgn.ai/defi/quotation/v1/wallet/sol/activity/${wallet}?type=buy&type=sell&token=${mint}&limit=100`;
    const res = await fetch(url, { headers: GMGN_HEADERS, timeout: 10000 });
    if (res.ok) {
      const data = await res.json();
      const acts = data?.data?.activities || [];
      let boughtSol = 0, soldSol = 0;
      for (const a of acts) {
        const addr = (a.token_address || a.address || "").toLowerCase();
        if (addr !== mint.toLowerCase()) continue;
        const sol = parseFloat(a.sol_amount || a.cost || 0);
        if (a.type === "buy" || a.event_type === "buy") boughtSol += sol;
        else if (a.type === "sell" || a.event_type === "sell") soldSol += sol;
      }
      if (boughtSol > 0 || soldSol > 0) {
        return { bought_sol: boughtSol, sold_sol: soldSol, pnl: soldSol - boughtSol, source: "activity" };
      }
    }
  } catch (_) {}

  return { bought_sol: 0, sold_sol: 0, pnl: 0, source: "none" };
}

// ─── API: /api/scan ─────────────────────────────────────────

app.post("/api/scan", async (req, res) => {
  const { wallets, mint } = req.body;
  if (!wallets || !mint || !Array.isArray(wallets)) {
    return res.status(400).json({ error: "wallets[] and mint required" });
  }

  console.log(`\n${"═".repeat(55)}`);
  console.log(`🚀 Scan: ${wallets.length} wallets | ${mint.slice(0, 8)}...${mint.slice(-4)}`);
  console.log(`${"═".repeat(55)}`);

  try {
    const totalSupply = await getTotalSupply(mint);
    console.log(`📊 Supply: ${(totalSupply / 1e6).toFixed(2)}M`);

    // Параллельное сканирование всех кошельков
    const results = await Promise.all(
      wallets.map(async (wallet, i) => {
        await sleep(i * 80); // лёгкий stagger

        console.log(`🔍 [${i + 1}/${wallets.length}] ${wallet.slice(0, 6)}...${wallet.slice(-4)}`);

        const [balance, gmgn] = await Promise.all([
          getTokenBalance(wallet, mint),
          getGmgnPnL(wallet, mint),
        ]);

        const holdPct = totalSupply > 0 ? (balance / totalSupply) * 100 : 0;

        console.log(`  ✅ Sold:${gmgn.sold_sol.toFixed(1)} | Hold:${holdPct.toFixed(2)}% | src:${gmgn.source}`);

        return {
          wallet,
          walletShort: wallet.slice(0, 4) + "..." + wallet.slice(-4),
          balance,
          holdingPercent: holdPct,
          boughtSol: gmgn.bought_sol,
          soldSol: gmgn.sold_sol,
          pnl: gmgn.pnl,
          source: gmgn.source,
        };
      })
    );

    const totals = results.reduce(
      (a, r) => ({
        totalBought: a.totalBought + r.boughtSol,
        totalSold: a.totalSold + r.soldSol,
        totalPnl: a.totalPnl + r.pnl,
        totalHoldingPercent: a.totalHoldingPercent + r.holdingPercent,
      }),
      { totalBought: 0, totalSold: 0, totalPnl: 0, totalHoldingPercent: 0 }
    );

    console.log(`\n📊 TOTAL → Sold: ${totals.totalSold.toFixed(2)} SOL | Holding: ${totals.totalHoldingPercent.toFixed(2)}%\n`);

    res.json({ success: true, totalSupply, wallets: results, totals });
  } catch (err) {
    console.error("❌ Error:", err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Start ──────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`\n⚡ Wallet Scanner → http://localhost:${PORT}`);
  console.log(`📡 RPC: ${RPC_URL.slice(0, 50)}...\n`);
});
