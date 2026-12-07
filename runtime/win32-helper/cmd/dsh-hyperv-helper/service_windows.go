//go:build windows

package main

import (
	"syscall"
	"unsafe"
)

const (
	serviceWin32OwnProcess  = 0x00000010
	serviceStartPending     = 0x00000002
	serviceStopPending      = 0x00000003
	serviceRunning          = 0x00000004
	serviceStopped          = 0x00000001
	serviceAcceptStop       = 0x00000001
	serviceAcceptShutdown   = 0x00000004
	serviceControlStop      = 0x00000001
	serviceControlShutdown  = 0x00000005
)

type serviceTableEntry struct {
	ServiceName *uint16
	ServiceProc uintptr
}

type serviceStatus struct {
	ServiceType             uint32
	CurrentState            uint32
	ControlsAccepted        uint32
	Win32ExitCode           uint32
	ServiceSpecificExitCode uint32
	CheckPoint              uint32
	WaitHint                uint32
}

var (
	advapi32Svc                = syscall.NewLazyDLL("advapi32.dll")
	procStartServiceCtrlDisp   = advapi32Svc.NewProc("StartServiceCtrlDispatcherW")
	procRegisterSvcCtrlHandler = advapi32Svc.NewProc("RegisterServiceCtrlHandlerExW")
	procSetServiceStatus       = advapi32Svc.NewProc("SetServiceStatus")
)

var (
	activeServiceRun  func(stop <-chan struct{})
	activeServiceStop chan struct{}
	activeStatusHandle uintptr
)

func setSvcState(state uint32) {
	if activeStatusHandle == 0 {
		return
	}
	st := serviceStatus{
		ServiceType:      serviceWin32OwnProcess,
		CurrentState:     state,
		ControlsAccepted: serviceAcceptStop | serviceAcceptShutdown,
	}
	if state == serviceStopped || state == serviceStartPending {
		st.ControlsAccepted = 0
	}
	_, _, _ = procSetServiceStatus.Call(activeStatusHandle, uintptr(unsafe.Pointer(&st)))
}

func svcCtrlHandler(control, _, _, _ uintptr) uintptr {
	switch uint32(control) {
	case serviceControlStop, serviceControlShutdown:
		setSvcState(serviceStopPending)
		select {
		case <-activeServiceStop:
		default:
			close(activeServiceStop)
		}
	}
	return 0
}

func svcMain(_ uint32, _ **uint16) uintptr {
	namePtr, _ := syscall.UTF16PtrFromString(serviceName)
	cb := syscall.NewCallback(svcCtrlHandler)
	h, _, _ := procRegisterSvcCtrlHandler.Call(uintptr(unsafe.Pointer(namePtr)), cb, 0)
	activeStatusHandle = h
	setSvcState(serviceRunning)
	if activeServiceRun != nil {
		activeServiceRun(activeServiceStop)
	}
	setSvcState(serviceStopped)
	return 0
}

func runAsWindowsService(run func(stop <-chan struct{})) error {
	activeServiceRun = run
	activeServiceStop = make(chan struct{})
	namePtr, err := syscall.UTF16PtrFromString(serviceName)
	if err != nil {
		return err
	}
	table := [2]serviceTableEntry{
		{ServiceName: namePtr, ServiceProc: syscall.NewCallback(svcMain)},
		{},
	}
	r, _, callErr := procStartServiceCtrlDisp.Call(uintptr(unsafe.Pointer(&table[0])))
	if r == 0 {
		return callErr
	}
	return nil
}
