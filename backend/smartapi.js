require("dotenv").config();

const { SmartAPI } = require("smartapi-javascript");
const { authenticator } = require("otplib");

const smartApi = new SmartAPI({
    api_key: process.env.API_KEY
});

let loggedIn = false;
let sessionData = null;
let loginPromise = null;

function hasUsableSession() {
    return Boolean(
        loggedIn &&
        sessionData &&
        sessionData.data &&
        sessionData.data.jwtToken &&
        sessionData.data.feedToken
    );
}

async function login({ force = false } = {}) {

    if (!force && hasUsableSession()) {
        return sessionData;
    }

    if (!force && loginPromise) {
        return loginPromise;
    }

    loginPromise = (async () => {
        const otp = authenticator.generate(
            process.env.TOTP_SECRET
        );

        const data = await smartApi.generateSession(
            process.env.CLIENT_CODE,
            process.env.PASSWORD,
            otp
        );

        if (!data || data.status === false || !data.data) {
            throw new Error(data?.message || "SmartAPI login failed");
        }

        sessionData = data;

        loggedIn = true;

        console.log("Login Success");

        return data;
    })();

    try {
        return await loginPromise;
    } finally {
        loginPromise = null;
    }
}

async function ensureLogin() {

    if (!hasUsableSession()) {
        await login();
    }

    return sessionData;
}

function getSessionData() {
    return sessionData;
}

module.exports = {
    smartApi,
    login,
    ensureLogin,
    getSessionData
};
