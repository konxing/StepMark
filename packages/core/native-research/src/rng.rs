/// 32-bit xorshift used by the TypeScript reference (`seededRandom`).
/// The bit operations mirror JavaScript's int32 shift/xor followed by `>>> 0`.
pub struct XorShift32 {
    state: u32,
}

impl XorShift32 {
    pub fn new(seed: i64) -> Self {
        let truncated = seed as u32;
        Self {
            state: if truncated == 0 { 0x9e37_79b9 } else { truncated },
        }
    }

    pub fn next_f64(&mut self) -> f64 {
        self.state ^= self.state << 13;
        self.state ^= self.state >> 17;
        self.state ^= self.state << 5;
        f64::from(self.state) / 4_294_967_296.0
    }

    pub fn next_index(&mut self, length: usize) -> usize {
        ((self.next_f64() * length as f64).floor() as usize).min(length.saturating_sub(1))
    }
}

#[cfg(test)]
mod tests {
    use super::XorShift32;

    #[test]
    fn zero_seed_uses_default_state_and_values_stay_in_range() {
        let mut rng = XorShift32::new(0);
        for _ in 0..100 {
            let value = rng.next_f64();
            assert!((0.0..1.0).contains(&value));
        }
        let mut rng = XorShift32::new(20261129);
        let first = rng.next_f64();
        let second = rng.next_f64();
        assert_ne!(first, second);
    }
}