FROM python:3.11-slim

WORKDIR /app

# Build-arg placement matters for caching: every RUN after an ARG gets it in
# its environment, so changing the ARG's value busts the cache of all later
# RUN steps. Each ARG is therefore declared right above the first step that
# uses it, not at the top of the file.

# Install system dependencies
# git is needed to vendor the Apollo and FlashSR repos below.
RUN apt-get update && apt-get install -y \
    ffmpeg \
    libsndfile1 \
    git \
    && rm -rf /var/lib/apt/lists/*

# Receive the build argument
ARG USE_GPU=false

# Install PyTorch based on USE_GPU
# If false, install CPU-only version to save space
# If true, install standard version (includes CUDA)
# Pinned: torch 2.16 removed torch.jit.script, which audiosr needs at import,
# and stem-fission needs >= 2.11. Re-check both when bumping.
RUN if [ "$USE_GPU" = "false" ]; then \
        echo "Installing CPU-only PyTorch..." && \
        pip install --no-cache-dir torch==2.15.0 torchaudio==2.11.1 --index-url https://download.pytorch.org/whl/cpu; \
    else \
        echo "Installing GPU-enabled PyTorch..." && \
        pip install --no-cache-dir torch==2.15.0 torchaudio==2.11.1; \
    fi

# Copied after the torch step so editing requirements.txt doesn't force a
# multi-GB torch re-download.
COPY requirements.txt .

# Install remaining dependencies (demucs will use the pre-installed torch).
# audiosr declares gradio but never imports it: dropping it (in the same layer)
# removes a web stack with known vulnerabilities, and its pillow<11 cap.
RUN pip install --no-cache-dir -r requirements.txt \
    && pip uninstall -y gradio gradio-client orjson \
    && pip install --no-cache-dir "pillow>=12.3"

# --- Vendor Apollo (JusperLee/Apollo) for the recovery stage ---
# Not published as a pip package; look2hear/ (its model framework) is
# vendored inside the Apollo repo itself, so cloning it is sufficient — it's
# driven via backend/apollo_infer.py as a subprocess (see backend/restore.py).
# NOTE: this noticeably increases image size (Apollo's own deps + checkpoint).
#
# Pinned to the exact commit this image was built and end-to-end tested
# against, so the vendored inference API can't shift under us (and so Docker's
# layer cache can't silently keep serving a stale `main`). To bump, pass
# --build-arg APOLLO_COMMIT=<full sha> (a branch/tag name also works) and
# re-verify the recovery stage.
# `git init` + fetch-by-SHA pulls only that one commit instead of cloning main
# first (GitHub allows shallow fetches of any reachable SHA). .git is dropped
# in the same layer (~90MB) — nothing reads git metadata at runtime; the code
# is only imported/run from /app/apollo.
ARG APOLLO_COMMIT=e84bcacc59d5455f05d86a5c97dd4aeb3c14dbb6
RUN git init -q /app/apollo \
    && git -C /app/apollo fetch -q --depth 1 https://github.com/JusperLee/Apollo.git "$APOLLO_COMMIT" \
    && git -C /app/apollo -c advice.detachedHead=false checkout -q FETCH_HEAD \
    && rm -rf /app/apollo/.git
ENV PYTHONPATH="/app/apollo:${PYTHONPATH}"
ENV APOLLO_REPO_ID=JusperLee/Apollo

# Checkpoint downloads have to ride out a slow or stalling link to Hugging
# Face's CDN: huggingface_hub drops a read after 10 s of silence and gives up
# after five resumes, which failed whole builds on the multi-hundred-MB
# FlashSR files. Hence a longer read timeout (kept at runtime too: AudioSR,
# and FlashSR when its prefetch is skipped, download on first use) and
# build_retry.sh around each prefetch below; every retry resumes the
# .incomplete file left in the cache. The sed strips CRLF in case the script
# was checked out on Windows without .gitattributes.
ENV HF_HUB_DOWNLOAD_TIMEOUT=120 \
    HF_HUB_ETAG_TIMEOUT=60
COPY build_retry.sh /usr/local/bin/retry
RUN sed -i 's/\r$//' /usr/local/bin/retry && chmod 755 /usr/local/bin/retry

# Prefetch the Apollo checkpoint at build time so the image is self-contained
# and the first real request isn't a multi-minute cold download.
#
# NOTE: Apollo's own `BaseModel.from_pretrain(path, ...)` (look2hear/models/
# base_model.py) does NOT take a Hugging Face repo id despite the upstream
# demo passing one — it does `torch.load(path, ...)` directly on its first
# argument, so it needs an already-downloaded local checkpoint file. This was
# confirmed by actually building this image and hitting
# `FileNotFoundError: 'JusperLee/Apollo'` on an earlier version of this step.
# The fix is the same one apollo_infer.py uses at request time: download via
# huggingface_hub first, which also happens to warm its on-disk cache here.
#
# NOTE: docker-compose.*.yml mount a `demucs_cache` volume at /root/.cache at
# *runtime*; on first container start, Docker initializes an empty named
# volume from the image's existing directory contents, so this build-time
# cache is preserved rather than shadowed — but if that volume already
# exists from a prior run without this cache, it won't be retroactively
# populated. Delete/recreate the volume if you need to force a refresh.
#
# The three model prefetches (Apollo, FlashSR, BS-Roformer) are deliberately
# separate RUN steps: each is its own cached layer, so a failed download or an
# edit to a later one doesn't re-download the earlier multi-hundred-MB ones.
RUN retry 5 python -c "\
from huggingface_hub import hf_hub_download; \
hf_hub_download(repo_id='JusperLee/Apollo', filename='pytorch_model.bin')"

# AudioSR downloads its own (large) diffusion checkpoints on first use rather
# than at build time — its weights are considerably bigger than Apollo's and
# it's the secondary/opt-in model, so we accept a first-run download instead
# of always bloating the image.

# --- Vendor FlashSR (jakeoneijk/FlashSR_Inference) for the recovery stage ---
# Not published on PyPI. Unlike Apollo, it does ship a setup.py, so `pip
# install` on the clone pulls its real declared dependencies instead of us
# guessing them — the FlashSR/ and TorchJaekwon/ directories inside the repo
# are the actual importable packages (see backend/flashsr_infer.py's
# sys.path handling), matched to a real usage example, not the official
# README alone (which was incomplete).
#
# Pinned and fetched the same way as Apollo above. .git is removed only
# *after* `pip install .` (its setup.py uses a static version today, but a
# git-derived version would need the metadata at install time).
ARG FLASHSR_COMMIT=2292814a7ef74f61a5479c8d96e653d2f90f369d
RUN git init -q /app/flashsr \
    && git -C /app/flashsr fetch -q --depth 1 https://github.com/jakeoneijk/FlashSR_Inference.git "$FLASHSR_COMMIT" \
    && git -C /app/flashsr -c advice.detachedHead=false checkout -q FETCH_HEAD \
    && pip install --no-cache-dir /app/flashsr \
    && rm -rf /app/flashsr/.git
ENV PYTHONPATH="/app/flashsr:${PYTHONPATH}"
ENV FLASHSR_REPO_ID=jakeoneijk/FlashSR_weights

# FlashSR's three checkpoint files (~3 GB, by far the largest) are not baked in
# by default: FlashSR is opt-in, and flashsr_infer.py downloads them on its
# first use into the demucs_cache volume. --build-arg PREFETCH_FLASHSR=true (or
# PREFETCH_FLASHSR=true in .env) bakes them in, e.g. for an offline server.
# NOTE: FlashSR_weights is a HF *dataset* repo (huggingface.co/datasets/...),
# not a model repo — confirmed by an actual build failing with a 401
# "Repository Not Found" until repo_type="dataset" was added here.
ARG PREFETCH_FLASHSR=false
RUN if [ "$PREFETCH_FLASHSR" = "true" ]; then \
        retry 5 python -c "\
from huggingface_hub import hf_hub_download; \
[hf_hub_download(repo_id='jakeoneijk/FlashSR_weights', filename=f, repo_type='dataset') for f in ('student_ldm.pth', 'sr_vocoder.pth', 'vae.pth')]"; \
    else \
        echo "Skipping the FlashSR checkpoint prefetch (PREFETCH_FLASHSR=$PREFETCH_FLASHSR)"; \
    fi

# Warm BS-Roformer's default model cache at build time too (its own default
# cache location, not a custom --output-dir, so the runtime CLI finds it
# without a first-request download).
RUN retry 5 python -c "\
from bs_roformer import DEFAULT_MODEL, ensure_model_assets; \
ensure_model_assets(DEFAULT_MODEL)"

# Lightweight app-level deps (database access) get their own late layer:
# editing requirements-app.txt only rebuilds from here, instead of re-running
# the torch install, the Apollo/FlashSR vendoring and every checkpoint
# prefetch above as an edit to requirements.txt would.
COPY requirements-app.txt .
RUN pip install --no-cache-dir -r requirements-app.txt

# Last on purpose: editing backend .py files only rebuilds from here, leaving
# the torch/deps/vendor/model layers above cached.
COPY . .

# Recovery models only load in a subprocess when a job asks for one, so a
# dependency bump that breaks FlashSR's imports would otherwise surface there.
RUN python -c "import flashsr_infer"

# Apply pending DB migrations, then serve. compose starts this only once the
# db service reports healthy (see docker-compose.*.yml).
CMD ["sh", "-c", "alembic upgrade head && exec uvicorn main:app --host 0.0.0.0 --port 8000"]
