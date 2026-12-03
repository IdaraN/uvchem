// Site settings. Edit this file once after you create your MQTT broker (see README.md).
// Nothing here is secret: the password is typed in at sign-in and never stored in this file.
window.UVCHEM_CONFIG = {
  // broker address from the EMQX Cloud deployment overview, e.g. "x1a2b3c4.ala.us-east-1.emqxsl.com"
  broker: "of1b9e26.ala.us-east-1.emqxsl.com",
  // secure WebSocket port and path: EMQX Cloud Serverless 8084 + "/mqtt"; HiveMQ Cloud 8884 + "/mqtt"
  wsPort: 8084,
  wsPath: "/mqtt",
  // must match DEVICE_PREFIX in the firmware's config.h
  topicPrefix: "uvchem",
  // long-term history. Channel ID and Read API key from thingspeak.com (leave readKey empty for a public channel)
  thingspeak: { channel: "3607344", readKey: "" },
  // name shown in the header and the browser tab
  siteName: "UV-Chem Sensor Network",
  labName: ""
};
