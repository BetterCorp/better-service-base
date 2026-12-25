//! UTC timestamps shared by runtime logs, telemetry and example events.
use time::{OffsetDateTime, macros::format_description};

pub fn now() -> String {
    format_utc(OffsetDateTime::now_utc())
}

pub fn from_unix_nanos(nanos: i64) -> String {
    format_utc(
        OffsetDateTime::from_unix_timestamp_nanos(nanos.into())
            .expect("signed 64-bit nanoseconds fit within the supported calendar"),
    )
}

fn format_utc(value: OffsetDateTime) -> String {
    // Preserve the wire format: whole seconds or millisecond, microsecond or nanosecond precision.
    let mut stamp = value
        .format(format_description!(
            "[year]-[month]-[day]T[hour]:[minute]:[second]"
        ))
        .expect("UTC date and time are available");
    let ns = value.nanosecond();
    if ns != 0 {
        let digits = if ns.is_multiple_of(1_000_000) {
            3
        } else if ns.is_multiple_of(1_000) {
            6
        } else {
            9
        };
        stamp.push('.');
        stamp.push_str(&format!("{ns:09}")[..digits]);
    }
    stamp.push_str("+00:00");
    stamp
}

#[cfg(test)]
mod tests {
    #[test]
    fn pre_epoch_timestamp() {
        assert_eq!(
            super::from_unix_nanos(-1),
            "1969-12-31T23:59:59.999999999+00:00"
        );
    }
}
