//! Process-local stand-in for the three macOS generic password calls used by TypePro.
use security_framework::base::{Error, Result};
use std::{collections::BTreeMap, sync::Mutex};

static RECORDS: Mutex<BTreeMap<(String, String), Vec<u8>>> = Mutex::new(BTreeMap::new());

pub fn get_generic_password(service: &str, account: &str) -> Result<Vec<u8>> {
    RECORDS.lock().unwrap().get(&(service.into(), account.into())).cloned()
        .ok_or_else(|| Error::from_code(-25300))
}

pub fn set_generic_password(service: &str, account: &str, value: &[u8]) -> Result<()> {
    RECORDS.lock().unwrap().insert((service.into(), account.into()), value.to_vec());
    Ok(())
}

pub fn delete_generic_password(service: &str, account: &str) -> Result<()> {
    RECORDS.lock().unwrap().remove(&(service.into(), account.into())).map(|_| ())
        .ok_or_else(|| Error::from_code(-25300))
}
