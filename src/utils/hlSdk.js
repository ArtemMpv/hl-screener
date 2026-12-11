// HL API using nomeida/hyperliquid SDK - FIXED (działa!)
import { Hyperliquid } from 'hyperliquid'

const sdk = new Hyperliquid({
  testnet: false,
  enableWs: false,
})

// Method: sdk.info.getAllMids() (not via perpetuals!)
export async function getAllMids() {
  return sdk.info.getAllMids()
}

// Method via perp
export async function getMeta() {
  return sdk.info.perpetuals.getMeta()
}

export async function getFundingHistory(coin, startTime, endTime = Date.now()) {
  return sdk.info.perpetuals.getFundingHistory(coin, startTime, endTime)
}

export async function getPredictedFundings() {
  return sdk.info.perpetuals.getPredictedFundings()
}

export async function getOpenInterest(coin, startTime, endTime = Date.now()) {
  return sdk.info.perpetuals.getOpenInterest(coin, startTime, endTime)
}

// User-specific via perp
export async function getUserState(userAddress) {
  return sdk.info.perpetuals.getClearinghouseState(userAddress)
}

export async function getUserFunding(userAddress, startTime, endTime) {
  return sdk.info.perpetuals.getUserFunding(userAddress, startTime, endTime)
}

export async function getUserOpenOrders(userAddress) {
  return sdk.info.perpetuals.getUserOpenOrders(userAddress)
}

export async function getUserFills(userAddress) {
  return sdk.info.perpetuals.getUserFills(userAddress)
}

// Spot methods
export async function getSpotMeta() {
  return sdk.info.spot?.getMeta()
}

// Export SDK instance for direct access if needed
export { sdk }

export default {
  getAllMids,
  getMeta,
  getFundingHistory,
  getPredictedFundings,
  getOpenInterest,
  getUserState,
  getUserFunding,
  getUserOpenOrders,
  getUserFills,
  getSpotMeta,
  sdk,
}