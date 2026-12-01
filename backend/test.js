require("dotenv").config();
const { authenticator } = require("otplib");

const secret = process.env.TOTP_SECRET;
if (!secret) {
    throw new Error("TOTP_SECRET is not set in environment");
}

const otp = authenticator.generate(secret);

console.log("OTP:", otp);