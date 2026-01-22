const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { exec } = require("child_process");

const app = express();

/* ===============================
   QUEUE CONFIG
================================ */
const MAX_CONCURRENT_JOBS = 2;
let activeJobs = 0;
const jobQueue = [];
const jobStatus = {};

/* ===============================
   HELPERS
================================ */
function createJobId() {
  return crypto.randomBytes(6).toString("hex");
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function runNextJob() {
  if (activeJobs >= MAX_CONCURRENT_JOBS) return;
  if (jobQueue.length === 0) return;

  const job = jobQueue.shift();
  activeJobs++;

  job()
    .catch(() => {})
    .finally(() => {
      activeJobs--;
      runNextJob();
    });
}

/* ===============================
   MULTER (1GB, 10 FILES)
================================ */
const storage = multer.diskStorage({
  destination: "uploads/",
  filename: (req, file, cb) => {
    cb(null, Date.now() + "-" + crypto.randomUUID() + path.extname(file.originalname));
  },
});

const upload = multer({
  storage,
  limits: {
    files: 10,
    fileSize: 1024 * 1024 * 1024,
  },
});

/* ===============================
   UI
================================ */
app.get("/", (req, res) => {
  res.send(`
    <h2>SaaS Audio Leveler</h2>
    <p>Max 10 files · 1GB each · Queue enabled</p>
    <form action="/upload" method="POST" enctype="multipart/form-data">
      <input type="file" name="files" multiple required />
      <br><br>
      <button type="submit">Upload & Process</button>
    </form>
  `);
});

/* ===============================
   UPLOAD (CREATE JOB)
================================ */
app.post("/upload", upload.array("files", 10), (req, res) => {
  if (!req.files || req.files.length === 0) {
    return res.send("No files uploaded");
  }

  const jobId = createJobId();
  const jobDir = path.join("outputs", `job_${jobId}`);
  ensureDir(jobDir);

  jobStatus[jobId] = {
    status: "QUEUED",
    files: req.files.map(f => f.originalname),
    completed: [],
  };

  jobQueue.push(() => processJob(jobId, jobDir, req.files));
  runNextJob();

  res.redirect(`/status/${jobId}`);
});

/* ===============================
   STATUS PAGE (UPDATED)
================================ */
app.get("/status/:jobId", (req, res) => {
  const job = jobStatus[req.params.jobId];
  if (!job) return res.send("Invalid job ID");

  let html = `<h3>Job Status: ${req.params.jobId}</h3>`;
  html += `<p>Status: <b>${job.status}</b></p><ul>`;

  for (const file of job.files) {
    const done = job.completed.includes(file);
    html += `<li>${file} — ${done ? "✅ Done" : "⏳ Processing"}</li>`;
  }

  html += "</ul>";

  if (job.status === "DONE") {
    html += "<h4>Downloads:</h4><ul>";
    job.completed.forEach(f => {
      const ext = path.extname(f);
      const base = path.basename(f, ext);
      html += `<li>
        <a href="/download/${req.params.jobId}/${base} finished${ext}">
          ${base} finished${ext}
        </a>
      </li>`;
    });
    html += "</ul>";
  } else {
    html += `<p>Refresh this page to update status.</p>`;
  }

  /* ✅ UPLOAD NEW FILES BUTTON */
  html += `
    <hr>
    <a href="/" style="font-size:16px;">⬅ Upload new files</a>
  `;

  res.send(html);
});

/* ===============================
   PROCESS JOB
================================ */
async function processJob(jobId, jobDir, files) {
  jobStatus[jobId].status = "PROCESSING";

  for (const file of files) {
    await processFile(file, jobDir);
    jobStatus[jobId].completed.push(file.originalname);
  }

  jobStatus[jobId].status = "DONE";
}

/* ===============================
   PROCESS FILE
================================ */
function processFile(file, jobDir) {
  return new Promise((resolve, reject) => {
    const inputPath = file.path;
    const ext = path.extname(file.originalname);
    const base = path.basename(file.originalname, ext);
    const outputFile = `${base} finished${ext}`;
    const outputPath = path.join(jobDir, outputFile);

    const probeCmd =
      `ffprobe -v error -select_streams v -show_entries stream=index -of csv=p=0 "${inputPath}"`;

    exec(probeCmd, (_, probeOut) => {
      const hasVideo = probeOut.trim() !== "";

      const analyzeCmd =
        `ffmpeg -hide_banner -nostats -i "${inputPath}" ` +
        `-filter:a loudnorm=I=-16:TP=-1:LRA=11:print_format=json ` +
        `-f null -`;

      exec(analyzeCmd, (err, __, stderr) => {
        if (err) return reject(err);

        const data = JSON.parse(stderr.match(/\{[\s\S]*?\}/)[0]);

        let filters =
          `loudnorm=I=-16:TP=-1:LRA=11:` +
          `measured_I=${data.input_i}:` +
          `measured_TP=${data.input_tp}:` +
          `measured_LRA=${data.input_lra}:` +
          `measured_thresh=${data.input_thresh}:linear=true`;

        if (data.input_lra > 15) {
          filters += `,acompressor=threshold=-18dB:ratio=2:attack=30:release=300`;
        }
        if (data.input_lra < 6) {
          filters += `,afftdn=nr=6:nf=-50:tn=1`;
        }

        const cmd = hasVideo
          ? `ffmpeg -y -i "${inputPath}" -map 0:v -map 0:a -c:v copy -filter:a "${filters}" "${outputPath}"`
          : `ffmpeg -y -i "${inputPath}" -vn -filter:a "${filters}" "${outputPath}"`;

        exec(cmd, err2 => {
          fs.unlink(inputPath, () => {});
          if (err2) return reject(err2);
          resolve();
        });
      });
    });
  });
}

/* ===============================
   DOWNLOAD
================================ */
app.get("/download/:jobId/:file", (req, res) => {
  const p = path.join("outputs", `job_${req.params.jobId}`, req.params.file);
  if (!fs.existsSync(p)) return res.status(404).send("Not found");
  res.download(p);
});

/* ===============================
   AUTO CLEANUP (24h)
================================ */
setInterval(() => {
  const OUTPUT_DIR = "outputs";
  const MAX_AGE = 24 * 60 * 60 * 1000;

  fs.readdir(OUTPUT_DIR, (_, jobs) => {
    jobs?.forEach(job => {
      const jobPath = path.join(OUTPUT_DIR, job);
      fs.stat(jobPath, (_, stat) => {
        if (stat && Date.now() - stat.mtimeMs > MAX_AGE) {
          fs.rm(jobPath, { recursive: true, force: true }, () => {});
          delete jobStatus[job.replace("job_", "")];
        }
      });
    });
  });
}, 60 * 60 * 1000);

/* ===============================
   START
================================ */
app.listen(3000, () => {
  console.log("SERVER RUNNING → http://localhost:3000");
});
