#ifndef CA_FFT_INTERNAL_H
#define CA_FFT_INTERNAL_H

#include "ca_internal.h"

/* Magnitude scales matching BASS_DATA_FFT2048 (calibrated against
 * tests/golden/fft-*.bass.f32), divided by the number of windowed samples: a
 * full-scale sine reads 1.0 (the Hann window's 0.5 coherent gain is
 * compensated) and the DC bin is not doubled. */
#define CA_FFT_OUTPUT_SCALE 4.0f
#define CA_FFT_DC_SCALE 2.0f

/* Mono input buffer and periodic Hann window of CA_FFT_SIZE samples, letting
 * the playback tap fuse copy + mono downmix + windowing directly into `input`
 * before ca__fft_run_windowed(). */
float *ca__fft_input(ca_fft *fft);
const float *ca__fft_window(const ca_fft *fft);
/* Transforms the first `count` already-windowed input samples (zero-padding
 * the rest) and writes CA_FFT_BINS magnitudes into `out`. */
int ca__fft_run_windowed(ca_fft *fft, int count, float *out);
/* Transforms the first `count` unwindowed mono input samples (applying the
 * Hann window and zero-padding the rest). */
int ca__fft_run_mono(ca_fft *fft, int count, float *out);

#endif /* CA_FFT_INTERNAL_H */
