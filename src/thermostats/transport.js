const grpc = require("@grpc/grpc-js");
const { Timestamp } = require("google-protobuf/google/protobuf/timestamp_pb");
const { createClients } = require("../lorawan/inventory");
const { GetDeviceRequest, GetDeviceQueueItemsRequest, DeviceQueueItem, EnqueueDeviceQueueItemRequest } = require("@chirpstack/chirpstack-api/api/device_pb");
const { GetApplicationRequest } = require("@chirpstack/chirpstack-api/api/application_pb");

function createTransport(config, clients = createClients(config)) {
  const metadata = new grpc.Metadata();
  metadata.set("authorization", `Bearer ${config.apiToken}`);
  const invoke = (client, method, request) => new Promise((resolve, reject) => {
    client[method](request, metadata, { deadline: new Date(Date.now() + 5000) },
      (error, value) => error ? reject(error) : resolve(value));
  });
  return {
    async validate(device) {
      const request = new GetDeviceRequest(); request.setDevEui(device.dev_eui);
      const remote = (await invoke(clients.device, "get", request)).getDevice();
      if (!remote || remote.getIsDisabled() || remote.getApplicationId() !== device.application_id
        || remote.getDeviceProfileId() !== device.profile_id) throw new Error("ChirpStack device identity changed");
      const app = new GetApplicationRequest(); app.setId(device.application_id);
      const application = (await invoke(clients.application, "get", app)).getApplication();
      if (!application || application.getTenantId() !== config.tenantId) throw new Error("ChirpStack tenant mismatch");
    },
    async queue(devEui) {
      const request = new GetDeviceQueueItemsRequest(); request.setDevEui(devEui); request.setCountOnly(false);
      const response = await invoke(clients.device, "getQueue", request);
      const items = response.getResultList();
      if (items.length !== response.getTotalCount() || items.length > 1000) throw new Error("Incomplete or oversized ChirpStack queue");
      return items.map(item => ({ id: item.getId(), expiresAt: item.getExpiresAt()?.toDate().getTime() ?? null }));
    },
    async enqueue(devEui, bytes, expiresAt) {
      const item = new DeviceQueueItem();
      item.setDevEui(devEui); item.setFPort(2); item.setConfirmed(false);
      item.setIsEncrypted(false); item.setData(bytes); item.setExpiresAt(Timestamp.fromDate(new Date(expiresAt)));
      const request = new EnqueueDeviceQueueItemRequest(); request.setQueueItem(item);
      const response = await invoke(clients.device, "enqueue", request);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(response.getId())) throw new Error("Missing ChirpStack queue identifier");
      return response.getId();
    },
    close() { for (const client of Object.values(clients)) client.close(); }
  };
}
module.exports = { createTransport };
