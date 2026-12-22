package system

// TODO: this is confusing, make common package with common/types common/helpers etc

import (
	"encoding/json"
	"fmt"
	"time"

	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/entities/container"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/entities/smart"
	"github.com/M-cheng-web/tracera-sdk/agent/system/internal/entities/systemd"
	"github.com/fxamacker/cbor/v2"
)

type Stats struct {
	Cpu               float64              `json:"cpu" cbor:"0,keyasint"`
	Mem               float64              `json:"m" cbor:"2,keyasint"`
	MemUsed           float64              `json:"mu" cbor:"3,keyasint"`
	MemPct            float64              `json:"mp" cbor:"4,keyasint"`
	MemBuffCache      float64              `json:"mb" cbor:"5,keyasint"`
	Swap              float64              `json:"s,omitempty" cbor:"7,keyasint,omitempty"`
	SwapUsed          float64              `json:"su,omitempty" cbor:"8,keyasint,omitempty"`
	DiskTotal         float64              `json:"d" cbor:"9,keyasint"`
	DiskUsed          float64              `json:"du" cbor:"10,keyasint"`
	DiskPct           float64              `json:"dp" cbor:"11,keyasint"`
	Temperatures      map[string]float64   `json:"t,omitempty" cbor:"20,keyasint,omitempty"`
	ExtraFs           map[string]*FsStats  `json:"efs,omitempty" cbor:"21,keyasint,omitempty"`
	GPUData           map[string]GPUData   `json:"g,omitempty" cbor:"22,keyasint,omitempty"`
	Bandwidth         [2]uint64            `json:"b" cbor:"26,keyasint"` // [sent bytes/s, recv bytes/s], including measured zero
	LoadAvg           [3]float64           `json:"la,omitempty" cbor:"28,keyasint"`
	Battery           Battery              `json:"bat" cbor:"29,keyasint"`                      // [percent, charge state], availability in Collection
	NetworkInterfaces map[string][4]uint64 `json:"ni,omitempty" cbor:"31,keyasint,omitempty"`   // [upload bytes, download bytes, total upload, total download]
	DiskIO            [2]uint64            `json:"dio" cbor:"32,keyasint"`                      // [read bytes/s, write bytes/s]; availability in CombinedData.Collection
	CpuBreakdown      []float64            `json:"cpub,omitempty" cbor:"33,keyasint,omitempty"` // [user, system, iowait, steal, idle]
	CpuCoresUsage     Uint8Slice           `json:"cpus,omitempty" cbor:"34,keyasint,omitempty"` // per-core busy usage [CPU0..]
	DiskIoStats       [6]float64           `json:"dios" cbor:"35,keyasint"`                     // [read time %, write time %, io utilization %, r_await ms, w_await ms, weighted io %]
	Fans              map[string]uint16    `json:"f,omitempty" cbor:"36,keyasint,omitempty"`
	Batteries         map[string]uint8     `json:"bats,omitempty" cbor:"37,keyasint,omitempty"`
	DiskIOTotal       [2]uint64            `json:"diot" cbor:"38,keyasint"` // [total read bytes, total write bytes] cumulative device counters
}

// Uint8Slice wraps []uint8 to customize JSON encoding while keeping CBOR efficient.
// JSON: encodes as array of numbers (avoids base64 string).
// CBOR: falls back to default handling for []uint8 (byte string), keeping payload small.
type Uint8Slice []uint8

func (s Uint8Slice) MarshalJSON() ([]byte, error) {
	if s == nil {
		return []byte("null"), nil
	}
	// Convert to wider ints to force array-of-numbers encoding.
	arr := make([]uint16, len(s))
	for i, v := range s {
		arr[i] = uint16(v)
	}
	return json.Marshal(arr)
}

// Battery stores the representative battery's percent and charge state.
// Its custom JSON encoding keeps the public and persisted representation as a
// numeric tuple under both encoding/json v1 and v2.
type Battery [2]uint8

func (b Battery) MarshalJSON() ([]byte, error) {
	return json.Marshal([2]uint16{uint16(b[0]), uint16(b[1])})
}

// MarshalCBOR deliberately uses uint16 values. fxamacker encodes [2]uint8 as a
// byte string, while the public Agent protocol defines battery as a numeric
// two-item tuple. Widening preserves the tuple on every supported platform.
func (b Battery) MarshalCBOR() ([]byte, error) {
	return cbor.Marshal([2]uint16{uint16(b[0]), uint16(b[1])})
}

func (b *Battery) UnmarshalCBOR(data []byte) error {
	var values []uint16
	if err := cbor.Unmarshal(data, &values); err != nil {
		return err
	}
	if len(values) != 2 || values[0] > 100 || values[1] > 5 {
		return fmt.Errorf("battery must contain a valid percent and charge-state tuple")
	}
	*b = Battery{uint8(values[0]), uint8(values[1])}
	return nil
}

func (b *Battery) UnmarshalJSON(data []byte) error {
	var values []uint16
	if err := json.Unmarshal(data, &values); err != nil {
		return err
	}
	if len(values) != 2 || values[0] > 100 || values[1] > 5 {
		return fmt.Errorf("battery must contain a valid percent and charge-state tuple")
	}
	*b = Battery{uint8(values[0]), uint8(values[1])}
	return nil
}

type GPUData struct {
	Measured    GPUFields          `json:"-" cbor:"-"`
	Name        string             `json:"n" cbor:"0,keyasint"`
	Temperature float64            `json:"-"`
	MemoryUsed  float64            `json:"mu,omitempty,omitzero" cbor:"1,keyasint,omitempty,omitzero"`
	MemoryTotal float64            `json:"mt,omitempty,omitzero" cbor:"2,keyasint,omitempty,omitzero"`
	Usage       float64            `json:"u" cbor:"3,keyasint,omitempty"`
	Power       float64            `json:"p,omitempty" cbor:"4,keyasint,omitempty"`
	Count       float64            `json:"-"`
	Engines     map[string]float64 `json:"e,omitempty" cbor:"5,keyasint,omitempty"`
	PowerPkg    float64            `json:"pp,omitempty" cbor:"6,keyasint,omitempty"`
}

type GPUFields uint8

const (
	GPUUsage GPUFields = 1 << iota
	GPUMemoryUsed
	GPUMemoryTotal
	GPUPower
	GPUPackagePower
	GPUTemperature
)

// Zero is emitted only when a collector positively measured the field.
// Unsupported measurements remain absent instead of becoming fabricated zeros.
func (g GPUData) MarshalCBOR() ([]byte, error) {
	fields := map[uint64]any{0: g.Name}
	for _, field := range []struct {
		key   uint64
		mask  GPUFields
		value float64
	}{{1, GPUMemoryUsed, g.MemoryUsed}, {2, GPUMemoryTotal, g.MemoryTotal}, {3, GPUUsage, g.Usage}, {4, GPUPower, g.Power}, {6, GPUPackagePower, g.PowerPkg}} {
		if g.Measured&field.mask != 0 || field.value != 0 {
			fields[field.key] = field.value
		}
	}
	if len(g.Engines) > 0 {
		fields[5] = g.Engines
	}
	return cbor.Marshal(fields)
}

type FsStats struct {
	IOReported     bool      `json:"-" cbor:"-"`
	Time           time.Time `json:"-"`
	Root           bool      `json:"-"`
	Mountpoint     string    `json:"-"`
	Name           string    `json:"-"`
	DiskTotal      float64   `json:"d" cbor:"0,keyasint"`
	DiskUsed       float64   `json:"du" cbor:"1,keyasint"`
	TotalRead      uint64     `json:"tr,omitzero" cbor:"9,keyasint,omitzero"`  // cumulative device read bytes
	TotalWrite     uint64     `json:"tw,omitzero" cbor:"10,keyasint,omitzero"` // cumulative device write bytes
	DiskReadBytes  uint64     `json:"rb" cbor:"6,keyasint,omitempty"`
	DiskWriteBytes uint64     `json:"wb" cbor:"7,keyasint,omitempty"`
	DiskIoStats    [6]float64 `json:"dios,omitzero" cbor:"8,keyasint,omitzero"` // [read time %, write time %, io utilization %, r_await ms, w_await ms, weighted io %]
}

func (f FsStats) MarshalCBOR() ([]byte, error) {
	fields := map[uint64]any{0: f.DiskTotal, 1: f.DiskUsed}
	if f.IOReported {
		fields[6], fields[7] = f.DiskReadBytes, f.DiskWriteBytes
		fields[8], fields[9], fields[10] = f.DiskIoStats, f.TotalRead, f.TotalWrite
	}
	return cbor.Marshal(fields)
}

type NetIoStats struct {
	BytesRecv uint64
	BytesSent uint64
	Time      time.Time
	Name      string
}

type Os = uint8

const (
	Linux Os = iota
	Darwin
	Windows
	Freebsd
)

type ConnectionType = uint8

const (
	ConnectionTypeNone ConnectionType = iota
	ConnectionTypeSSH
	ConnectionTypeWebSocket
)

// Core system data that is needed in All Systems table
type Info struct {
	Hostname      string             `json:"h,omitempty" cbor:"0,keyasint,omitempty"`
	Cores         int                `json:"c,omitzero" cbor:"2,keyasint,omitzero"`
	Threads       int                `json:"t,omitempty" cbor:"3,keyasint,omitempty"`
	Uptime        uint64             `json:"u" cbor:"5,keyasint"`
	Cpu           float64            `json:"cpu" cbor:"6,keyasint"`
	MemPct        float64            `json:"mp" cbor:"7,keyasint"`
	DiskPct       float64            `json:"dp" cbor:"8,keyasint"`
	AgentVersion  string             `json:"v" cbor:"10,keyasint"`
	GpuPct        float64            `json:"g,omitempty" cbor:"12,keyasint,omitempty"`
	DashboardTemp float64            `json:"dt,omitempty" cbor:"13,keyasint,omitempty"`
	Os            Os                 `json:"os,omitempty" cbor:"14,keyasint,omitempty"`
	BandwidthBytes uint64            `json:"bb" cbor:"18,keyasint"`
	LoadAvg        [3]float64        `json:"la,omitempty" cbor:"19,keyasint"`
	ConnectionType ConnectionType    `json:"ct,omitempty" cbor:"20,keyasint,omitempty,omitzero"`
	ExtraFsPct     map[string]float64 `json:"efs,omitempty" cbor:"21,keyasint,omitempty"`
	Services       []uint16          `json:"sv,omitempty" cbor:"22,keyasint,omitempty"`  // [totalServices, numFailedServices]
	Battery        Battery           `json:"bat,omitzero" cbor:"23,keyasint,omitzero"`   // [percent, charge state]
	RootDiskName   string            `json:"rdn,omitempty" cbor:"24,keyasint,omitempty"` // custom name for root disk (set via FILESYSTEM=device__name)
}

// Data that does not change during process lifetime and is not needed in All Systems table
type Details struct {
	Hostname      string        `cbor:"0,keyasint"`
	Kernel        string        `cbor:"1,keyasint,omitempty"`
	Cores         int           `cbor:"2,keyasint"`
	Threads       int           `cbor:"3,keyasint"`
	CpuModel      string        `cbor:"4,keyasint"`
	Os            Os            `cbor:"5,keyasint"`
	OsName        string        `cbor:"6,keyasint"`
	Arch          string        `cbor:"7,keyasint"`
	Podman        bool          `cbor:"8,keyasint,omitempty"`
	MemoryTotal   uint64        `cbor:"9,keyasint"`
	SmartInterval time.Duration `cbor:"10,keyasint,omitempty"`
}

// Final data structure to return to the hub
type CombinedData struct {
	Stats           Stats              `json:"stats" cbor:"0,keyasint"`
	Info            Info               `json:"info" cbor:"1,keyasint"`
	Containers      []*container.Stats `json:"container" cbor:"2,keyasint"`
	SystemdServices []*systemd.Service `json:"systemd,omitempty" cbor:"3,keyasint,omitempty"`
	Details         *Details           `cbor:"4,keyasint,omitempty"`
	// SystemdServicesUpdated distinguishes an authoritative empty last-known
	// inventory from a response that omitted systemd data.
	SystemdServicesUpdated bool `json:"systemdUpdated,omitempty" cbor:"5,keyasint,omitempty"`
	// Fixed protocol 0.20.0 quality vocabulary. Missing devices are not inferred
	// to be unsupported; only an explicitly collected set is reported.
	Collection map[string]string `json:"collection" cbor:"6,keyasint"`
	// SmartDevices is the most recent successful bounded SMART inventory. It is
	// carried in normal snapshots so current projection, history and alerts all
	// consume the same authority instead of depending on an Admin detail call.
	SmartDevices   map[string]smart.SmartData `json:"smart,omitempty" cbor:"7,keyasint,omitempty"`
	SmartComplete  bool                       `json:"smartComplete,omitempty" cbor:"8,keyasint,omitempty"`
	SmartUpdatedAt int64                      `json:"smartUpdatedAt,omitempty" cbor:"9,keyasint,omitempty"`
	// SystemdUpdatedAt identifies when the cached inventory was actually read
	// from systemd. Re-emitting it keeps last-known state visible without
	// pretending every 60-second snapshot was a fresh ten-minute refresh.
	SystemdUpdatedAt int64 `json:"systemdUpdatedAt,omitempty" cbor:"10,keyasint,omitempty"`
}
