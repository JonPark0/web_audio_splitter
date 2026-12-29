"""
Separation dispatch module.

Adds BS-Roformer (via the `bs-roformer-infer` pip package) and Stem Fission
(facebookresearch/stem-fission) as separation engines alongside the existing
Demucs CLI, without disturbing the rest of the pipeline: every engine is made
to produce the same
`out_dir/<model>/<task_id>/<stem>.wav` directory shape that main.py's
result/download/spectrogram endpoints and the recovery stage (restore.py)
already key off `task_info["model"]` to build — so none of that code needs
to know which engine actually produced the stems.
"""
import os
import shutil
from pathlib import Path

import jobs

DEMUCS_MODELS = {
    "htdemucs", "htdemucs_ft", "htdemucs_6s", "hdemucs_mmi",
    "mdx", "mdx_extra", "mdx_q", "mdx_extra_q", "SIG",
}
BS_ROFORMER_MODEL = "bs_roformer"
# Our model id -> the stem-fission CLI's --model.
STEM_FISSION_MODELS = {
    "stem_fission_small": "v1-Small",
    "stem_fission_large": "v1-Large",
}
SEPARATION_MODELS = DEMUCS_MODELS | {BS_ROFORMER_MODEL} | set(STEM_FISSION_MODELS)
# Stems that are a mix of the other stems rather than a separated source —
# BS-Roformer emits "instrumental.wav" alongside its six stems. They're
# still returned as tracks, but the recovery stage skips them: restoring a
# sum of already-restored sources is redundant work (1 of 7 BS-Roformer
# stems).
DERIVED_STEMS = {"instrumental"}


class SeparationError(RuntimeError):
    """Raised when a separation subprocess fails or produces no output."""


def describe_failure(stderr: str) -> str:
    """A short, actionable reason from a separator's stderr."""
    text = stderr or ""
    if "out of memory" in text.lower():
        return "the GPU ran out of memory (try htdemucs, a shorter file, or wait for other jobs)"
    lines = [l.strip() for l in text.strip().splitlines() if l.strip()]
    return lines[-1][:300] if lines else "unknown error"


def separate_audio(file_path: Path, out_dir: Path, model: str, shifts: int, device: str) -> None:
    if model in DEMUCS_MODELS:
        _separate_demucs(file_path, out_dir, model, shifts)
    elif model == BS_ROFORMER_MODEL:
        _separate_bs_roformer(file_path, out_dir, device)
    elif model in STEM_FISSION_MODELS:
        _separate_stem_fission(file_path, out_dir, model)
    else:
        raise SeparationError(f"Unknown separation model '{model}'")


def _decode_to_wav(src: Path, dst: Path):
    """Decode any audio/video file to a stereo 44.1 kHz float WAV."""
    return jobs.run([
        "ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-i", str(src),
        "-vn", "-ac", "2", "-ar", "44100", "-c:a", "pcm_f32le", str(dst),
    ])


def _separate_demucs(file_path: Path, out_dir: Path, model: str, shifts: int) -> None:
    # -n: Model selection, --out: Output directory. Demucs creates its own
    # out_dir/<model>/<input_stem>/*.wav layout — unchanged from the
    # original inline implementation this was extracted from.
    cmd = ["demucs", "-n", model, "--out", str(out_dir), str(file_path)]
    if shifts > 0:
        cmd.extend(["--shifts", str(shifts)])

    process = jobs.run(cmd)  # cancellable; raises jobs.JobCancelled
    if process.returncode != 0:
        raise SeparationError(f"Demucs separation failed: {process.stderr[-2000:]}")


def _separate_bs_roformer(file_path: Path, out_dir: Path, device: str) -> None:
    # bs-roformer-infer's CLI works on a whole folder, not a single file —
    # stage the one input file in its own scratch folder, then move the
    # produced stems into the same out_dir/<model>/<task_id>/ shape Demucs
    # already uses (task_id == file_path.stem, since uploads are saved as
    # <task_id><ext> — see main.py's /upload).
    #
    # NOTE: no --device flag is documented for the CLI (only CUDA
    # auto-detection); `device` is accepted here for API symmetry with
    # _separate_demucs and future use, but isn't passed through yet —
    # confirmed empirically that this needs revisiting if auto-detection
    # doesn't pick the right device in practice.
    task_id = file_path.stem
    scratch_in = out_dir / f".bs_roformer_in_{task_id}"
    scratch_out = out_dir / f".bs_roformer_out_{task_id}"
    scratch_in.mkdir(parents=True, exist_ok=True)
    scratch_out.mkdir(parents=True, exist_ok=True)
    if file_path.suffix.lower() == ".wav":
        shutil.copy(file_path, scratch_in / file_path.name)
    else:
        # The CLI only picks up .wav files, so an mp3/flac/mp4 upload failed
        # with "No .wav files found" — decode it to WAV first (stereo 44.1 kHz,
        # what the model was trained on; the video stream is dropped).
        decode = _decode_to_wav(file_path, scratch_in / f"{task_id}.wav")
        if decode.returncode != 0:
            shutil.rmtree(scratch_in, ignore_errors=True)
            shutil.rmtree(scratch_out, ignore_errors=True)
            raise SeparationError(f"Could not decode the audio for BS-Roformer: {describe_failure(decode.stderr)}")

    cmd = [
        "bs-roformer-infer",
        "--input_folder", str(scratch_in),
        "--store_dir", str(scratch_out),
    ]
    try:
        process = jobs.run(cmd)  # cancellable; raises jobs.JobCancelled
    except jobs.JobCancelled:
        shutil.rmtree(scratch_in, ignore_errors=True)
        shutil.rmtree(scratch_out, ignore_errors=True)
        raise

    if process.returncode != 0:
        shutil.rmtree(scratch_in, ignore_errors=True)
        shutil.rmtree(scratch_out, ignore_errors=True)
        raise SeparationError(f"BS-Roformer separation failed: {process.stderr[-2000:]}")

    # rglob defensively: exact nesting under store_dir isn't documented —
    # the same category of gap that made AudioSR's output land in a nested
    # timestamped folder (see restore.py's _restore_audiosr). Don't trust
    # a flat glob until proven.
    produced = sorted(scratch_out.rglob("*.wav"))
    if not produced:
        shutil.rmtree(scratch_in, ignore_errors=True)
        shutil.rmtree(scratch_out, ignore_errors=True)
        raise SeparationError("BS-Roformer did not produce any output files")

    final_dir = out_dir / BS_ROFORMER_MODEL / task_id
    final_dir.mkdir(parents=True, exist_ok=True)
    # bs-roformer-infer names outputs "<input_stem>_<stem>.wav" (e.g.
    # "<task_id>_vocals.wav") — confirmed by a real run. Strip that prefix
    # so filenames match Demucs' plain "vocals.wav" convention; the
    # frontend derives its display label directly from the filename.
    prefix = f"{task_id}_"
    for f in produced:
        name = f.name[len(prefix):] if f.name.startswith(prefix) else f.name
        shutil.move(str(f), str(final_dir / name))

    shutil.rmtree(scratch_in, ignore_errors=True)
    shutil.rmtree(scratch_out, ignore_errors=True)


def _separate_stem_fission(file_path: Path, out_dir: Path, model: str) -> None:
    # The CLI writes <output-dir>/<input stem>/<stem>.wav, so pointing it at
    # out_dir/<model> gives the shared layout directly. It picks CUDA by
    # itself when available. Weights are downloaded on first use to
    # ~/.cache/torch/hub/checkpoints (in the demucs_cache volume).
    task_id = file_path.stem
    scratch_in = out_dir / f".{model}_in_{task_id}"
    scratch_in.mkdir(parents=True, exist_ok=True)
    try:
        # Always decoded: the model rejects more than two channels, and WAV
        # variants its own reader doesn't know would go through TorchCodec.
        wav = scratch_in / f"{task_id}.wav"
        decode = _decode_to_wav(file_path, wav)
        if decode.returncode != 0:
            raise SeparationError(f"Could not decode the audio for Stem Fission: {describe_failure(decode.stderr)}")

        # v1-Large would default to "highest", 6x the work of "medium".
        process = jobs.run([  # cancellable; raises jobs.JobCancelled
            "stem-fission", str(wav),
            "--model", STEM_FISSION_MODELS[model],
            "--quality", os.getenv("STEM_FISSION_QUALITY") or "medium",
            "--output-dir", str(out_dir / model),
        ])
        if process.returncode != 0:
            raise SeparationError(f"Stem Fission separation failed: {process.stderr[-2000:]}")
    finally:
        shutil.rmtree(scratch_in, ignore_errors=True)
