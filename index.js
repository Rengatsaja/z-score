const express = require('express');
const axios = require('axios');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';

const Z_LEN = 20;
const NORM_LEN = 500;
const CHECK_INTERVAL_MS = 60 * 1000;

let lastAlertBarTime = { z: null, vd: null };
let lastStatus = 'Menunggu pengecekan pertama...';

async function fetchYahoo5m(symbol) {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=5m&range=5d`;
    const res = await axios.get(url, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        timeout: 10000
    });
    const result = res.data.chart.result[0];
    const timestamps = result.timestamp || [];
    const closes = result.indicators.quote[0].close || [];
    const data = [];
    for (let i = 0; i < timestamps.length; i++) {
        if (closes[i] !== null && closes[i] !== undefined) {
            data.push({ time: timestamps[i], close: closes[i] });
        }
    }
    return data;
}

function calcSMA(arr, len) {
    const slice = arr.slice(-len);
    return slice.reduce((a, b) => a + b, 0) / slice.length;
}

function calcStdev(arr, len, mean) {
    const slice = arr.slice(-len);
    const variance = slice.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / slice.length;
    return Math.sqrt(variance);
}

function calcNormSeries(arr, len) {
    const result = [];
    for (let i = 0; i < arr.length; i++) {
        const start = Math.max(0, i - len + 1);
        const slice = arr.slice(start, i + 1);
        const lo = Math.min(...slice);
        const hi = Math.max(...slice);
        const denom = hi - lo;
        result.push(denom === 0 ? 50 : ((arr[i] - lo) / denom) * 100);
    }
    return result;
}

async function sendTelegram(text) {
    if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
        console.log('[ALERT LOG - TOKEN/CHAT ID BELUM DIISI]:', text);
        return;
    }
    await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
        chat_id: TELEGRAM_CHAT_ID,
        text,
        parse_mode: 'HTML'
    });
}

async function checkMarket() {
    lastStatus = 'Sedang mengambil data dari Yahoo Finance...';
    console.log(lastStatus);
    try {
        const [spxData, djiData, vixData] = await Promise.all([
            fetchYahoo5m('ES=F'),
            fetchYahoo5m('YM=F'),
            fetchYahoo5m('^VIX')
        ]);

        console.log(`Jumlah data -> ES=F: ${spxData.length}, YM=F: ${djiData.length}, ^VIX: ${vixData.length}`);

        if (spxData.length < Z_LEN + 2 || djiData.length < 10 || vixData.length < 10) {
            lastStatus = `Data kurang! ES=F: ${spxData.length}, YM=F: ${djiData.length}, ^VIX: ${vixData.length}`;
            console.log(lastStatus);
            return;
        }

        // 1. Z-Score skala 50
        const spxCloses = spxData.map(d => d.close);
        const currBarTime = spxData[spxData.length - 1].time;
        const currPrice = spxCloses[spxCloses.length - 1];

        const meanCurr = calcSMA(spxCloses, Z_LEN);
        const devCurr = calcStdev(spxCloses, Z_LEN, meanCurr);
        const zCurr = devCurr === 0 ? 50 : 50 + ((currPrice - meanCurr) / devCurr) * 10;

        const prevCloses = spxCloses.slice(0, -1);
        const meanPrev = calcSMA(prevCloses, Z_LEN);
        const devPrev = calcStdev(prevCloses, Z_LEN, meanPrev);
        const zPrev = devPrev === 0 ? 50 : 50 + ((prevCloses[prevCloses.length - 1] - meanPrev) / devPrev) * 10;

        const zNaik = zPrev <= 50 && zCurr > 50;
        const zTurun = zPrev >= 50 && zCurr < 50;

        // 2. Normalisasi DJI & VIX (skala 0-100)
        const djiNorm = calcNormSeries(djiData.map(d => d.close), NORM_LEN);
        const vixNorm = calcNormSeries(vixData.map(d => d.close), NORM_LEN);

        const djiCurr = djiNorm[djiNorm.length - 1];
        const djiPrev = djiNorm[djiNorm.length - 2];
        const vixCurr = vixNorm[vixNorm.length - 1];
        const vixPrev = vixNorm[vixNorm.length - 2];

        const vdNaik = vixPrev <= djiPrev && vixCurr > djiCurr;
        const vdTurun = vixPrev >= djiPrev && vixCurr < djiCurr;

        lastStatus = `US500 (ES=F): ${currPrice.toFixed(2)} | Z50: ${zCurr.toFixed(2)} | DJI (YM=F): ${djiCurr.toFixed(1)} | VIX: ${vixCurr.toFixed(1)}`;
        console.log(lastStatus);

        const waktu = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });

        if ((zNaik || zTurun) && lastAlertBarTime.z !== currBarTime) {
            lastAlertBarTime.z = currBarTime;
            const arah = zNaik ? 'NAIK tembus 50' : 'TURUN tembus 50';
            await sendTelegram(
                `<b>ALERT US500 (TF 5m)</b>\n` +
                `Sinyal: <b>Z-Score ${arah}</b>\n` +
                `Z-Score 50: <b>${zCurr.toFixed(2)}</b>\n` +
                `Harga (ES=F): <b>${currPrice.toFixed(2)}</b>\n` +
                `DJI: ${djiCurr.toFixed(1)} | VIX: ${vixCurr.toFixed(1)}\n` +
                `Waktu: ${waktu} WIB`
            );
        }

        if ((vdNaik || vdTurun) && lastAlertBarTime.vd !== currBarTime) {
            lastAlertBarTime.vd = currBarTime;
            const arahVD = vdNaik ? 'VIX memotong KE ATAS DJI' : 'VIX memotong KE BAWAH DJI';
            await sendTelegram(
                `<b>ALERT VIX / DJI (TF 5m)</b>\n` +
                `Sinyal: <b>${arahVD}</b>\n` +
                `DJI: <b>${djiCurr.toFixed(1)}</b> | VIX: <b>${vixCurr.toFixed(1)}</b>\n` +
                `Z-Score 50: ${zCurr.toFixed(2)}\n` +
                `Waktu: ${waktu} WIB`
            );
        }
    } catch (err) {
        lastStatus = `Error fetch: ${err.message}`;
        console.error(lastStatus);
    }
}

app.get('/', (req, res) => {
    res.json({ status: 'ACTIVE 24/7', lastStatus });
});

app.get('/test-telegram', async (req, res) => {
    try {
        await sendTelegram('Tes berhasil! Bot alert 24 jam dari noconfig.app aktif.');
        res.send('Pesan tes dikirim ke Telegram.');
    } catch (err) {
        res.status(500).send('Gagal kirim Telegram: ' + err.message);
    }
});

app.listen(PORT, () => {
    console.log(`Server berjalan di port ${PORT}`);
    checkMarket();
    setInterval(checkMarket, CHECK_INTERVAL_MS);
});
