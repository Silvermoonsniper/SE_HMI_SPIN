# SE_HMI_SPIN

## Getting started
## SE_HMI_SPIN

An HMI front-end for SECoP devices built on top of the Spin framework. This repository contains the GUI (HTML/CSS/JS) and automatic discovery of SECoP nodes via UDP broadcasting, exposes device parameters to the frontend, and persists visual layouts to disk.


This README explains how to run the project, the recommended development workflow (where to edit files), and troubleshooting steps for layout persistence and asset serving.

### Highlights / Features
- Spin-based HMI page under
- Backend plugin `configuration/node_manager.py`:
	- Discovers SECoP nodes
	- Exposes device parameters to the frontend (`device_params.json`, the json will be automatically generated once you start the application)
	- Saves / lists / serves layout JSON files from project `layout/` directory
- Fast and continuous prototyping of system layout for experiment system with different level of complexity with both localStorage (browser) and server-side save/load

---

## Getting started

Prerequisites:
- Python 3.10+ 
- Docker and docker-compose 

Create your own configuration file `.env`, refer to `.env.example`, then run locally via Docker Compose (recommended):

```bash
docker compose up
# or to tail logs
docker compose logs -f
```

Open the browser at http://localhost:8001.

## Bluesky experiment control

Every saved GUI layout includes a **Bluesky** tab next to **Main**. The start page also links to `/bluesky`. The browser page connects to Bluesky through the existing FastAPI process. Select a QueueServer, open its Run Engine environment if needed, and add plans to the queue. **Stop plan** is available while the plan is paused. **Stop after current** lets that plan finish and leaves the remaining plans queued.

Set the following in the backend environment or the `.env` file used by Docker Compose. The backend resolves these addresses. Use `host.docker.internal` for services running on the Mac hosting Docker Desktop, or substitute your lab server hostname. Use the QueueServer user group configured for your experiment.

```dotenv
QSERVER_ZMQ_CONTROL_ADDRESS=tcp://host.docker.internal:60615
QSERVER_ZMQ_INFO_ADDRESS=tcp://host.docker.internal:60625
BLUESKY_ZMQ_DOCUMENT_ADDRESS=tcp://host.docker.internal:5578
BLUESKY_USER_GROUP=primary
REDIS_URL=host.docker.internal
REDIS_PORT=6379
```

Run `docker compose up -d --build se_hmi_spin` after adding the settings. For a Python deployment, run `uv sync --locked` and restart the backend. Live Table needs the document publisher address. Enable QueueServer console publishing to view its logs. Redis is optional and uses the Qt application's experiment, sample, and scan ID keys.

Set `BLUESKY_SERVERS` to a JSON array to offer multiple QueueServers. The profile list takes precedence over the single-server settings.

```dotenv
BLUESKY_SERVERS='[{"id":"sample","label":"Sample Environment","control":"tcp://sample-host:60615","info":"tcp://sample-host:60625","documents":"tcp://sample-host:5578","redis_url":"redis://sample-host:6379","user_group":"admin"},{"id":"beamline","label":"Beamline Control","control":"tcp://beamline-host:60616","info":"tcp://beamline-host:60626","documents":"tcp://beamline-host:5580","user_group":"beamline_control"}]'
```

Profiles also accept `user` for submitted plan identity, `public_key` for QueueServer CURVE encryption, `encoding` for the QueueServer wire format, `document_format` for `pickle` (the Qt default), `json`, or `msgpack`, `kernel_host` for the IPython kernel address, and `notepad` for queue editing with Run Engine controls disabled. The single-server configuration also reads `BLUESKY_USER`, `QSERVER_ZMQ_PUBLIC_KEY`, `BLUESKY_ZMQ_DOCUMENT_FORMAT`, and `QSERVER_HOST`.

For the **IPython Console**, start the QueueServer worker with an IPython kernel and allow the web backend to reach its kernel ports. Set `BLUESKY_CONSOLE_TOKEN` on the web backend and enter it in the browser console tab. The console executes code in the existing QueueServer kernel. Use authenticated HTTPS access for remote operators.


---

## Authors
Zhengyu Chen, department of Sample Envrionment, Helmholtz Zentrum Berlin.




