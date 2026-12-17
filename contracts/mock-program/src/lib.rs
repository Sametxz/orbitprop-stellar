//! A second program on the venue, for tests only: a trading competition.
//!
//! Anyone may `enter`; each entrant gets a venue account with the same
//! markets and limits, opened with this contract as the manager. `score`
//! reads an entry's balance from the venue. There is no fee, no phase and no
//! payout: the point is that the venue runs these accounts with exactly the
//! same engine as prop-challenge's, and neither program can act on the
//! other's accounts. The venue knows nothing about either.

#![no_std]

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, Address, Env, Vec};
use venue::{Limits, MarketSpec, Status, VenueClient};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// The account was not opened by this competition.
    NotOurs = 1,
    /// Storage the constructor writes is missing; cannot happen.
    Internal = 2,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Config,
    Entries,
}

#[contracttype]
#[derive(Clone)]
struct Config {
    venue: Address,
    oracle: Address,
    markets: Vec<MarketSpec>,
    limits: Limits,
}

#[contract]
pub struct Competition;

#[contractimpl]
impl Competition {
    pub fn __constructor(
        env: Env,
        venue: Address,
        oracle: Address,
        markets: Vec<MarketSpec>,
        limits: Limits,
    ) {
        let config = Config {
            venue,
            oracle,
            markets,
            limits,
        };
        env.storage().instance().set(&DataKey::Config, &config);
        env.storage()
            .instance()
            .set(&DataKey::Entries, &Vec::<u64>::new(&env));
    }

    /// Open a competition account for `trader`, who signs.
    pub fn enter(env: Env, trader: Address) -> Result<u64, Error> {
        let c = config(&env)?;
        let account = VenueClient::new(&env, &c.venue).open_account(
            &env.current_contract_address(),
            &trader,
            &c.oracle,
            &c.markets,
            &c.limits,
            &0,
        );
        // After the price source was read, so it cannot use the signature.
        trader.require_auth();
        let mut entries = entries(&env);
        entries.push_back(account);
        env.storage().instance().set(&DataKey::Entries, &entries);
        Ok(account)
    }

    /// The realised balance of an entry, as the venue reports it now; nothing
    /// for one that broke a loss limit. The halt closes it at the very price
    /// that broke the limit, the one exit that is not blind (T9), so no program
    /// may pay or rank by what it leaves.
    pub fn score(env: Env, account: u64) -> Result<i128, Error> {
        let c = config(&env)?;
        let venue = VenueClient::new(&env, &c.venue);
        if venue.info(&account).manager != env.current_contract_address() {
            return Err(Error::NotOurs);
        }
        let s = venue.summary(&account);
        Ok(if s.status == Status::Halted {
            0
        } else {
            s.balance
        })
    }

    pub fn entries(env: Env) -> Vec<u64> {
        entries(&env)
    }
}

fn config(env: &Env) -> Result<Config, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Config)
        .ok_or(Error::Internal)
}

fn entries(env: &Env) -> Vec<u64> {
    env.storage()
        .instance()
        .get(&DataKey::Entries)
        .unwrap_or_else(|| Vec::new(env))
}

#[cfg(test)]
mod test;
