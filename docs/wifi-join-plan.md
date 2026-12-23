# Check a Wi-Fi join plan

After [observing the network](connectivity.md#read-a-radio), open the physical
interface and choose **Wi-Fi → Read Wi-Fi**. Enter an SSID as text (1–32 UTF-8
bytes, including spaces), a band and a security family. The checks update as
you edit. The name is not looked up. No password, scan, saved profile or
connection is involved.

The band and security checks interpret the selected device’s NetworkManager
[`WirelessCapabilities` flags](https://networkmanager.dev/docs/api/latest/nm-dbus-types.html#NMDeviceWifiCapabilities).
Only a valid frequency report can confirm bands or rule out 2.4 or 5 GHz.
Older providers may not report 6 GHz. RSN and CCMP are separate device
capabilities, not proof of SAE, a working combination or successful access.
A band/security conflict concerns the proposed combination, not the radio.
Neither current link measurements nor manager-wide enablement identify the
network or establish what this radio supports.

An older agent can return link readings without capability flags. Check agent
and provider support if these remain unknown. Use **Clear draft** to start
over. Leaving the tab, reading again, going offline, losing access or expiry
discards the local draft. Refresh inventory after device replacement.
